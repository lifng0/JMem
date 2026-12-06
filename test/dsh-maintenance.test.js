import test from 'node:test'
import assert from 'node:assert/strict'
import {fixture} from './fixtures.js'
import {fakeEmbedding} from '../src/embedding.js'
import {applyTestFixture, associationCandidates, idleAssociationInput, residentHeading} from '../src/dsh-plugin.js'
import {associationSystem, associationTool} from '../src/association-prompt.js'
import {templates} from '../src/agent.js'

test('生产启用须先入批且已准备，关联及生产状态原子提交，重开不起重复副作用', async t => {
  const f = fixture(t)
  const db = f.open()
  const earlier = await db.create({'场景': '合成旧项'})
  db.maintenance.enqueue('synthetic', 'earlier', [earlier.id])
  assert.equal(db.maintenance.finish(earlier.id, {}), true)
  const unrelated = await db.create({'场景': '合成旁项'})
  const row = await db.create({'场景': '合成新项'}, {source: {sessionId: 'synthetic', seq: 0}},
    {sessionId: 'synthetic', seq: 0, assistant: 1, inputs: [2]})
  assert.equal(db.maintenance.finish(row.id, {}), false)
  db.maintenance.enqueue('synthetic', 'checkpoint', [row.id], [earlier.id])
  db.maintenance.enqueue('synthetic', 'checkpoint', [unrelated.id])
  assert.equal(db.maintenance.pending().find(m => m.id === unrelated.id).batch, undefined)
  assert.throws(() => db.maintenance.finish(row.id, {分区: [earlier.id]}))
  assert.equal(db.read(row.id).status, '待启用')
  assert.throws(() => db.maintenance.finish(row.id, null, AbortSignal.abort(new Error('synthetic cancelled'))))
  const reopened = f.open()
  assert.deepEqual(reopened.maintenance.visibleForBatch('checkpoint'), [earlier.id])
  assert.equal(reopened.maintenance.finish(row.id, {'关系': [earlier.id]}), true)
  assert.equal(reopened.maintenance.finish(row.id, {'关系': [earlier.id]}), false)
  assert.deepEqual(db.read(row.id).content['关系'], [earlier.id])
  assert.equal(db.read(row.id).status, '已启用')
  assert.equal(db.maintenance.jobs().find(job => 'mem:' + job.memory_id === row.id).phase, 'relation_vector_pending')
  assert.ok((await reopened.retry(row.id)).ready)
  reopened.maintenance.relationVectorsReady(row.id)
  assert.equal(db.maintenance.jobs().find(job => 'mem:' + job.memory_id === row.id).phase, 'enabled')
})

test('向量补算失败保留待启用，恢复后可启用并记录关联待补', async t => {
  let broken = true
  const fake = fakeEmbedding()
  const f = fixture(t, {embedding: {...fake, async embedDocuments(texts) {
    if (broken) throw Error('synthetic failure')
    return fake.embedDocuments(texts)
  }}})
  const db = f.open()
  const row = await db.create({'场景': '合成新项'})
  db.maintenance.enqueue('synthetic', 'checkpoint', [row.id])
  db.maintenance.vectorPending(row.id)
  assert.equal(db.maintenance.finish(row.id, null), false)
  assert.equal(db.read(row.id).status, '待启用')
  broken = false
  const reopened = f.open()
  assert.ok((await reopened.retry(row.id)).ready)
  assert.equal(reopened.maintenance.finish(row.id, null), true)
  assert.equal(reopened.maintenance.associationBacklog()[0].phase, 'relation_pending')
})

test('维护队列游标跨重开轮转，三类积压互不占用检查额度', async t => {
  const f = fixture(t)
  const first = f.open()
  const target = await first.create({'标签': '合成目标'})
  first.maintenance.enqueue('synthetic', 'target', [target.id])
  first.maintenance.finish(target.id, {})
  const lanes = {queued: [], relation_pending: [], relation_vector_pending: []}
  for (const [lane, ids] of Object.entries(lanes)) {
    for (let i = 0; i < 17; i++) {
      const {id} = await first.create({'标签': '合成记录'})
      ids.push(id)
      first.maintenance.enqueue('synthetic', id, [id])
      if (lane === 'relation_pending') first.maintenance.finish(id, null)
      if (lane === 'relation_vector_pending') first.maintenance.finish(id, {'合成关联': [target.id]})
    }
  }
  for (const [lane, ids] of Object.entries(lanes)) {
    assert.deepEqual(first.maintenance.workPage(lane).map(row => row.id), ids.slice(0, 16))
    first.maintenance.advance(lane, ids[15])
  }
  const reopened = f.open()
  for (const [lane, ids] of Object.entries(lanes)) {
    assert.deepEqual(reopened.maintenance.workPage(lane).map(row => row.id), [ids[16], ...ids.slice(0, 15)])
  }
})

const appendInput = (id, key, value) => ({记忆编号: id, 操作: '追加', 键: key, 值: value})
function* toolChunks(inputs) {
  for (const [index, input] of inputs.entries()) {
    const id = 'call-' + index
    const args = JSON.stringify(input)
    yield {type: 'tool-call-delta', index, id, name: 'memory_maintain_entries', argumentsDelta: args.slice(0, 7)}
    yield {type: 'tool-call-delta', index, id, argumentsDelta: args.slice(7)}
  }
  yield {type: 'finish', reason: {kind: 'tool-calls'}}
}

async function associationFixture(t, stream, {beforeMaintenance, ...timing} = {}) {
  const {directory} = fixture(t)
  const hooks = new Map()
  const agentHooks = new Map()
  const requests = []
  const queries = []
  const tools = new Map()
  const events = []
  const selection = {provider: 'fixture', model: 'script'}
  let settleIdle
  const idle = new Promise(resolve => { settleIdle = resolve })
  const session = {id: 'synthetic', header: {}, surface: {nodes: []}, snapshotEvents: () => events}
  const agent = {session, ctx: {
    on: (name, fn) => agentHooks.set(name, fn),
    systemPrompt: {section() {}, context() {}},
    tools: {register: tool => tools.set(tool.name, tool)},
  }, model: {current: () => selection},
  status: 'idle',
  runMaintenance(work) {
    beforeMaintenance?.()
    return work(new AbortController().signal).finally(settleIdle)
  }}
  const ctx = {
    on: (name, fn) => hooks.set(name, fn),
    tokenMeter: {estimateMessage: () => 1},
    llm: {async *stream(request) {
      requests.push(request)
      yield* stream(request)
    }},
  }
  let state
  applyTestFixture(ctx, {directory, namespace: () => 'synthetic', waitMs: 1000, idleMs: 5, ...timing,
    onReady: value => { state = value }}, fakeEmbedding())
  await hooks.get('agent/created')({agent})
  t.after(() => hooks.get('agent/disposed')({agent}))
  const {db} = state
  const text = value => ({role: 'user', content: [{type: 'text', text: value}]})
  const prefix = [text('完整未压缩原文：mem:1 和 mem:16 的旧约定先保留。'),
    text('本轮新增 mem:17、mem:18、mem:19、mem:20、mem:21。')]
  const candidates = []
  for (let i = 1; i <= 16; i++) {
    const row = await db.create({场景: '旧记录' + i, 原有关联: '已记下的文字'})
    db.maintenance.enqueue(session.id, null, [row.id])
    db.maintenance.finish(row.id, {})
    candidates.push(row)
  }
  state.db = {...db, async search(input) {
    queries.push(input)
    const start = (queries.length - 1) * 3
    return {results: candidates.slice(start, start + 3)}
  }}
  const rows = []
  for (let i = 0; i < 5; i++) rows.push(await db.create({
    第一个: '甲', 第二个: '乙', 第三个: '丙', 第四个: '丁', 第五个: ['戊', '己'],
  }, {source: {sessionId: session.id, seq: 0}}))
  function checkpoint(capture) {
    events.push({type: 'compaction/start', seq: 1, data: {compactionId: 'synthetic-checkpoint'}})
    if (capture) hooks.get('llm/stream')({sessionId: session.id, purpose: 'compaction', messages: [
      ...prefix, text('You are now acting as a compaction engine for this AI coding assistant. fixture instruction'),
    ]}, () => {})
    events.push(
      {type: 'compaction/summary', seq: 2, data: {compactionId: 'synthetic-checkpoint', shadowedSeqs: [0], llmStreamCall: true}},
      {type: 'user/message', seq: 3, data: text('压缩摘要替身'), surfaceOp: {op: 'replace'}, sourceEventSeqs: [1, 2, 0]},
      {type: 'compaction/end', seq: 4, data: {compactionId: 'synthetic-checkpoint'}},
    )
    db.maintenance.enqueue(session.id, 'synthetic-checkpoint', rows.map(row => row.id))
  }
  return {db, rows, queries, requests, tools, prefix, state, checkpoint,
    preStep: signal => agentHooks.get('agent/pre-step')({signal: signal ?? new AbortController().signal,
      modelSelection: selection}, async () => ({kind: 'enter'})),
    async idle() {
      agentHooks.get('agent/status')({status: 'idle'})
      const timer = setTimeout(() => {}, 1500)
      try { await idle } finally { clearTimeout(timer) }
    }}
}

test('压缩前文、已确认提示、最多十二项候选依次给模型，工具追加支持新旧记忆', async t => {
  const f = await associationFixture(t, () => toolChunks([
    appendInput('mem:17', '旧约定', 'mem:1'),
    appendInput('mem:1', '原有关联', ['mem:17', 'mem:17', 'mem:18']),
    appendInput('mem:1', '原有关联', 'mem:17'),
    appendInput('mem:18', '相邻记录', 'mem:17'),
    appendInput('mem:16', '只在前文出现的旧项', 'mem:17'),
    appendInput('mem:15', '未知写入目标', 'mem:17'),
    appendInput('mem:17', '超出候选上限', 'mem:15'),
    appendInput('mem:17', '自指', 'mem:17'),
    appendInput('mem:1', '分区', 'mem:17'),
    appendInput('mem:1', '非法值', ['mem:17', '注释']),
    {...appendInput('mem:1', '原有关联', 'mem:19'), 操作: '删除'},
    {...appendInput('mem:1', '原有关联', 'mem:19'), 操作: '修改', 原值: '已记下的文字'},
  ]))
  f.checkpoint(true)
  await f.preStep()
  assert.equal(f.requests.length, 1)
  const [request] = f.requests
  assert.equal(request.purpose, 'jmem-association')
  assert.deepEqual(request.tools, [associationTool])
  assert.deepEqual([...f.tools.keys()], ['memory_create', 'memory_search', 'memory_read', 'memory_help',
    'memory_bad_review', 'memory_mark_remaining_good'])
  assert.deepEqual(request.messages.slice(0, -1), f.prefix)
  const material = request.messages.at(-1).content[0].text
  assert.ok(material.startsWith(associationSystem))
  const retrieved = material.slice(material.indexOf(associationCandidates))
  assert.deepEqual(retrieved.match(/^mem:\d+$/gmu), Array.from({length: 12}, (_, i) => 'mem:' + (i + 1)))
  assert.doesNotMatch(JSON.stringify(request.messages), /visibleBefore|压缩摘要替身|fixture instruction/u)
  assert.equal(f.queries.length, 5)
  for (const query of f.queries) {
    assert.equal(query.返回条数, 3)
    assert.deepEqual(query.匹配词条, Object.fromEntries(Object.entries(f.rows[0].content)
      .map(([key, value]) => [key, {值: value}])))
  }
  assert.deepEqual(f.db.read('mem:17').content, {...f.rows[0].content, 旧约定: ['mem:1']})
  assert.deepEqual(f.db.read('mem:1').content, {场景: '旧记录1', 原有关联: ['已记下的文字', 'mem:17', 'mem:18']})
  assert.deepEqual(f.db.read('mem:18').content.相邻记录, ['mem:17'])
  assert.deepEqual(f.db.read('mem:16').content.只在前文出现的旧项, ['mem:17'])
  assert.ok(!Object.hasOwn(f.db.read('mem:15').content, '未知写入目标'))
  assert.ok(f.rows.every(row => f.db.read(row.id).status === '已启用'))
  f.state.setResidents(['mem:1', 'mem:2'])
  assert.ok(f.state.text.startsWith(residentHeading + '\n\n' + templates.heading + '\nmem:1'))
  assert.equal(f.state.text.split(templates.heading).length, 2)
  assert.match(f.state.text, /原有关联：1\. 已记下的文字 2\. mem:17 3\. mem:18/u)
  assert.doesNotMatch(f.state.text, /管理 ·/u)
})

test('闲置维护同步遇忙后重试，缺少捕获前文时用本批正文和候选补办', {timeout: 3000}, async t => {
  let attempts = 0
  const f = await associationFixture(t, () => toolChunks([appendInput('mem:17', '补写关系', 'mem:1')]), {
    beforeMaintenance() {
      if (++attempts === 1) throw Error('agent "synthetic" already has active work')
    },
  })
  f.checkpoint(false)
  await f.preStep()
  assert.equal(f.requests.length, 0)
  assert.equal(f.db.maintenance.associationBacklog().length, f.rows.length)
  assert.ok(f.rows.every(row => f.db.read(row.id).status === '已启用'))
  await f.idle()
  assert.equal(attempts, 2)
  const [request] = f.requests
  assert.equal(request.messages.length, 1)
  const text = request.messages[0].content[0].text
  assert.ok(text.startsWith(associationSystem + '\n\n' + idleAssociationInput))
  assert.ok(text.indexOf('\nmem:17\n') < text.indexOf(associationCandidates))
  assert.ok(text.indexOf('\nmem:1\n') > text.indexOf(associationCandidates))
  assert.doesNotMatch(text, /压缩摘要替身|完整未压缩原文/u)
  assert.deepEqual(f.db.read('mem:17').content.补写关系, ['mem:1'])
})

test('关联流失败、超时和旧 JSON 均不写入，具备条件的记忆仍启用', async t => {
  for (const mode of ['failure', 'timeout', 'legacy']) await t.test(mode, async t => {
    let settleLate
    const late = new Promise(resolve => { settleLate = resolve })
    const f = await associationFixture(t, async function* () {
      try {
        if (mode === 'legacy') {
          yield {type: 'text-delta', index: 0, text: '[{"from":"mem:17","key":"旧约定","to":"mem:1"}]'}
          yield {type: 'finish', reason: {kind: 'stop'}}
          return
        }
        yield [...toolChunks([appendInput('mem:17', '旧约定', 'mem:1')])][0]
        if (mode === 'timeout') {
          await new Promise(resolve => setTimeout(resolve, 120))
          yield* toolChunks([appendInput('mem:17', '旧约定', 'mem:1')])
        } else yield {type: 'finish', reason: {kind: 'error'}}
      } finally { settleLate() }
    }, {waitMs: 45})
    f.checkpoint(true)
    await f.preStep()
    assert.equal(f.requests.length, 1)
    await late
    assert.ok(f.rows.every(row => f.db.read(row.id).status === '已启用'))
    assert.deepEqual(f.db.read('mem:17').content, f.rows[0].content)
  })
})

test('取消后的工具调用无写入，待启用工作可在下一步重试', async t => {
  const cancel = new AbortController()
  let resumeStream
  const resume = new Promise(resolve => { resumeStream = resolve })
  let stopped
  const streamStopped = new Promise(resolve => { stopped = resolve })
  let attempts = 0
  const f = await associationFixture(t, async function* () {
    if (++attempts === 1) {
      try {
        cancel.abort(new Error('synthetic cancellation'))
        await resume
        yield* toolChunks([appendInput('mem:1', '迟到结果', 'mem:17')])
      } finally { stopped() }
    } else yield {type: 'finish', reason: {kind: 'stop'}}
  })
  f.checkpoint(true)
  await assert.rejects(f.preStep(cancel.signal), /synthetic cancellation/u)
  resumeStream()
  await streamStopped
  assert.equal(f.db.read('mem:17').status, '待启用')
  assert.ok(!Object.hasOwn(f.db.read('mem:1').content, '迟到结果'))
  await f.preStep()
  assert.equal(f.db.read('mem:17').status, '已启用')
  assert.ok(!Object.hasOwn(f.db.read('mem:1').content, '迟到结果'))
})
