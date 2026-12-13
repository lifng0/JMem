import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {fixture} from './fixtures.js'
import {fakeEmbedding} from '../src/embedding.js'
import {agentTools, templates} from '../src/agent.js'
import {associationTool} from '../src/association-prompt.js'
import {applyTestFixture, residentHeading} from '../src/dsh-plugin.js'
import {runDreamingRound} from '../src/dreaming.js'
import {dreamingSystem} from '../src/dreaming-prompt.js'
import {internal, openMemory} from '../src/store.js'

const now = Date.UTC(2026, 11, 6, 8)
const day = 86_400_000
const meter = {estimateMessage: () => 1}
const stop = {content: [], finish: 'stop', outputTokens: 1}
const call = (name, input, id = name) => ({type: 'tool-call', name, id, arguments: JSON.stringify(input)})
const turn = (...content) => ({content, finish: 'tool-calls', outputTokens: 1})
const mark = (id, result = '已处理', note) => call('memory_mark_progress', {'进度': [
  {'记忆编号': id, '结果': result, ...(note && {'说明': note})},
]})

function run(memory, complete, options = {}) {
  return runDreamingRound({memory, complete, tokenMeter: meter, residentBudget: 50, now: () => now, ...options})
}
async function active(db, content, stalledAssociation = false) {
  const row = await db.create(content)
  db.maintenance.enqueue('fixture', null, [row.id])
  db.maintenance.finish(row.id, stalledAssociation ? null : {})
  return row.id
}
function bad(db, id, retrievalId, ratedAt = now) {
  db.reviews.recordBad({id, retrievalId, ratedAt, sessionId: 'private-review-session', reason: 'private-review-reason'})
}
function scripted(steps) {
  let index = 0
  return async request => steps[index++]?.(request) ?? stop
}
async function waitFor(promise) {
  let timer
  const deadline = new Promise(resolve => { timer = setTimeout(() => resolve(false), 1000) })
  try {
    return await Promise.race([promise.then(() => true), deadline])
  } finally {
    clearTimeout(timer)
  }
}
function last(request) {
  return request.messages.at(-1).content[0].text
}

test('R3-1 R3-2 R3-3 R3-7 R3-13 R3-14 · 插件只在独立空闲计时器触发，对话可并行且维护消息串联', async t => {
  const {directory} = fixture(t)
  const hooks = new Map()
  const agentHooks = new Map()
  const contexts = new Map()
  const dialogue = new Map()
  const requests = []
  const route = {provider: 'fixture', model: 'dream'}
  let db
  let enter
  let release
  let finish
  const started = new Promise(resolve => { enter = resolve })
  const blocked = new Promise(resolve => { release = resolve })
  const settled = new Promise(resolve => { finish = resolve })
  let id
  const agent = {
    status: 'running',
    session: {id: 'dialogue', header: {}, surface: {nodes: []}, snapshotEvents: () => []},
    model: {current: () => route},
    runMaintenance() { assert.fail('Dreaming acquired the dialogue work slot') },
    ctx: {
      on: (event, fn) => agentHooks.set(event, fn),
      tools: {register: tool => dialogue.set(tool.name, tool)},
      systemPrompt: {section() {}, context: ctx => contexts.set(ctx.name, ctx)},
    },
  }
  applyTestFixture({
    on: (event, fn) => hooks.set(event, fn),
    tokenMeter: meter,
    llm: {async *stream(request) {
      requests.push(request)
      if (requests.length === 1) {
        enter()
        await blocked
        for (const [index, block] of [
          call('memory_update_residents', {'加入': [id]}),
          mark(id),
        ].entries()) {
          yield {type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments.slice(0, 5)}
          yield {type: 'tool-call-delta', index, id: block.id, argumentsDelta: block.arguments.slice(5)}
        }
        yield {type: 'usage', usage: {inputTokens: 50, outputTokens: 50}}
        yield {type: 'finish', reason: {kind: 'tool-calls'}, replayState: {opaque: true}}
      } else {
        yield {type: 'finish', reason: {kind: 'stop'}}
        finish()
      }
    }},
  }, {directory, namespace: () => 'synthetic-agent', idleMs: 10_000, dreaming: {idleMs: 20, maxMs: 5000},
    onReady: state => { db = state.db }}, fakeEmbedding())
  await hooks.get('agent/created')({agent})
  t.after(() => {
    release()
    return hooks.get('agent/disposed')({agent})
  })
  const setStatus = status => {
    agent.status = status
    agentHooks.get('agent/status')({status})
  }
  setStatus('idle')
  await delay(40)
  assert.equal(requests.length, 0, 'empty library never calls a model')
  setStatus('running')
  id = await active(db, {'场景': '并行检查'})
  await delay(25)
  assert.equal(requests.length, 0, 'active dialogue never starts dreaming')
  setStatus('idle')
  assert.equal(requests.length, 0, 'idle duration must elapse')
  assert.equal(await waitFor(started), true)
  assert.equal(requests[0].purpose, 'jmem-dreaming')
  assert.equal(requests[0].system, dreamingSystem)
  assert.equal(requests[0].messages.length, 1)
  assert.ok(!requests[0].tools.some(tool => tool.name === 'memory_bad_review' || tool.name === 'memory_mark_remaining_good'))
  assert.ok(dialogue.has('memory_bad_review') && !dialogue.has('memory_move_partition'))
  const secondHandle = fixtureHandle()
  assert.equal(await run(secondHandle, () => assert.fail('second dreaming run')), false)
  secondHandle.close()
  setStatus('running')
  assert.equal(requests[0].signal.aborted, false)
  const decision = await agentHooks.get('agent/pre-step')({signal: new AbortController().signal, modelSelection: route},
    async () => ({kind: 'enter'}))
  assert.equal(decision.kind, 'enter')
  assert.match(contexts.get('jmem-status').text(), /^当前时间：.*北京时间$/u)
  release()
  assert.equal(await waitFor(settled), true)
  assert.equal(requests[1].system, requests[0].system)
  assert.equal(requests[1].messages[0], requests[0].messages[0])
  assert.deepEqual(requests[1].messages.map(item => item.role), ['user', 'assistant', 'tool', 'tool'])
  assert.deepEqual(requests[1].messages[1].source.replayState, {opaque: true})
  assert.deepEqual(requests[1].messages.slice(2).map(item => item.toolCallId),
    ['memory_update_residents', 'memory_mark_progress'])
  assert.match(contexts.get('jmem-residents').text(), /场景：并行检查/u)
  setStatus('idle')
  await delay(50)
  assert.equal(requests.length, 2, 'settled inputs never open an empty round')

  function fixtureHandle() {
    // Match the plugin namespace, using a second SQLite connection to the same library.
    return openMemory({directory, agentId: 'synthetic-agent', embedding: fakeEmbedding()})
  }
})

test('R3-4 R3-5 R3-6 · 确认稿原样、批次有序、重复常驻保留、待启用仅编号', async t => {
  const {open} = fixture(t)
  const db = open()
  const continued = await active(db, {'特点': '常驻全文'})
  await run(db, scripted([request => {
    assert.doesNotMatch(last(request), new RegExp(residentHeading))
    return turn(mark(continued, '待继续', '保留疑点'))
  }]))
  db.maintenance.setResidents([continued])
  const rated = await active(db, {'特点': '差评正文'}, true)
  bad(db, rated, 'recent')
  bad(db, rated, 'expired', now - 8 * day)
  const fresh = await active(db, {'特点': '新增正文'})
  const pending = await db.create({'特点': '待启用正文不展示'})
  await run(db, scripted([request => {
    const text = last(request)
    assert.ok(text.indexOf('上次待继续\n') < text.indexOf('近期差评\n'))
    assert.ok(text.indexOf('近期差评\n') < text.indexOf('新增记忆\n'))
    assert.equal(text.match(/特点：常驻全文/g).length, 2)
    assert.match(text, /纳入原因 · 近 7 天差评 1 次 · 新增记忆 · 关联待补/u)
    assert.match(text, /管理 · 已启用 · 活跃 · 常驻/u)
    assert.match(text, /当前常驻 · mem:1 · 占用 1 token · 上限 50 token/u)
    assert.match(text, new RegExp('待启用 · ' + pending.id + '$'))
    assert.doesNotMatch(text, /private-review|评价 ·|待启用正文不展示/u)
    return turn(mark(continued), mark(rated), mark(fresh, '暂无法判断', '后续需要新依据'))
  }]))
  await db.append(fresh, {'旁注': '仅对话追加'})
  assert.equal(await run(db, () => assert.fail('关联待补或追加不应单独触发')), false)
  // SHA-256 锁定 D52 更新后的 Dreaming 提示词。
  assert.equal(createHash('sha256').update(dreamingSystem).digest('hex'),
    'd5af7945af1c42053449de3414fb4c93c6bdbd44d2577a5690ee065dbfce4839')
})

test('R3-2 R3-3 R3-12 · 批次快照保留晚到差评与新增，超时留待继续，输入和输出纳入 token 上限', async t => {
  const {open} = fixture(t)
  const db = open()
  const first = await active(db, {'场景': '先到'})
  let late
  await run(db, scripted([async () => {
    late = await active(db, {'场景': '晚到'})
    bad(db, first, 'during-round')
    return turn(mark(late), mark(first))
  }, request => {
    assert.match(request.messages.at(-2).content[0].text, /须属于本批/u)
    return stop
  }]), {batchSize: 1})
  await run(db, request => {
    assert.match(last(request), /近期差评\n/u)
    assert.doesNotMatch(last(request), /场景：晚到/u)
    return new Promise(() => {})
  }, {maxMs: 20, batchSize: 1}).then(() => assert.fail('expected timeout'),
    error => assert.equal(error.name, 'TimeoutError'))
  const reopened = open()
  assert.equal(reopened[internal].dreamingRecords().progress.find(row => row.id === first).result, '待继续')
  await run(reopened, scripted([request => {
    assert.match(request.messages[0].content[0].text, /^上次待继续/u)
    assert.match(request.messages[0].content[0].text, /场景：晚到/u)
    return turn(mark(first), mark(late))
  }]), {maxTokens: 10})
  assert.equal(await run(reopened, () => assert.fail('no new inputs')), false)
  bad(reopened, first, 'new-evidence')
  const reserved = []
  await run(reopened, scripted([request => {
    reserved.push(request.maxTokens)
    return {content: [mark(first)], finish: 'tool-calls', inputTokens: 4, outputTokens: request.maxTokens}
  }]), {maxTokens: 10})
  assert.equal(reserved[0], 6, 'estimated prompt, tools and closing reminder are charged')
  assert.equal(await run(reopened, () => assert.fail('no repeated bad review')), false)
})

test('R3-7 R3-8 R3-9 R3-11 R3-12 · 共用及专属工具、原子拒绝、追溯和检索一致性', async t => {
  const {open} = fixture(t)
  const db = open()
  const a = await active(db, {'记录': ['甲', '乙', '乙'], '内容标记': '甲记录'})
  const b = await active(db, {'记录': '适合作常驻'})
  const c = await active(db, {'记录': '预算过大'})
  const pending = (await db.create({'记录': '待启用'})).id
  const tokenMeter = {estimateMessage(message) {
    return message.content.some(block => block.text?.includes('记录：预算过大')) ? 8 : 2
  }}
  const move = (ids, target = '历史') => call('memory_move_partition', {'记忆编号': ids, '目标分区': target})
  const change = (action, value, original, key = '记录') => call('memory_maintain_entries',
    {'记忆编号': a, '操作': action, '键': key, '值': value, ...(original && {'原值': original})})
  const update = (add, remove) => call('memory_update_residents', {
    ...(add && {'加入': add}), ...(remove && {'移出': remove}),
  })
  const query = call('memory_query_residents', {})
  let created
  await run(db, scripted([request => {
    const names = new Set(request.tools.map(tool => tool.name))
    assert.equal(names.size, 10)
    for (const name of ['memory_create', 'memory_search', 'memory_read', 'memory_help']) assert.ok(names.has(name))
    assert.deepEqual(request.tools.find(tool => tool.name === associationTool.name).parameters, associationTool.parameters)
    return turn(query, update([b]), update([c], [b]), update([pending]), update([b], [b]),
      update(null, ['mem:999']), move([a, pending]), move([a]), move([a]), query)
  }, request => {
    const replies = request.messages.filter(item => item.role === 'tool').map(item => JSON.parse(item.content[0].text))
    assert.deepEqual(replies[0], {ids: [], usage: 0, limit: 5})
    assert.deepEqual(replies[1].ids, [b])
    assert.deepEqual(replies[2], {ok: false, ids: [b], usage: 2, limit: 5, projected: 8, reason: '超过常驻预算，保留原名单'})
    for (const reply of replies.slice(3, 7)) assert.equal(reply.ok, false)
    assert.deepEqual(replies[7], [{id: a, before: '活跃', after: '历史', changed: true}])
    assert.equal(replies[8][0].changed, false)
    assert.deepEqual(replies[9].ids, [b])
    assert.deepEqual(db.read(a).content['记录'], ['甲', '乙', '乙'])
    return turn(change('追加', c), change('修改', '修复', '乙'), change('删除', ['乙', c]),
      change('修改', '不写入', '不存在'), change('追加', '历史', undefined, '分区'), update([b]), update(null, [b]),
      move([b]), update([b]), call('memory_create', {'内容': {'记录': '梦中新建', '来源': a}}))
  }, request => {
    const replies = request.messages.filter(item => item.role === 'tool').slice(10).map(item => item.content[0].text)
    assert.deepEqual(JSON.parse(replies[1]).before, ['甲', '乙', '乙', c])
    assert.deepEqual(JSON.parse(replies[2]).after, ['甲', '修复'])
    assert.equal(JSON.parse(replies[3]).ok, false)
    assert.equal(JSON.parse(replies[4]).ok, false)
    assert.deepEqual(JSON.parse(replies[5]).unchanged, [b])
    assert.deepEqual(JSON.parse(replies[6]).removed, [b])
    assert.match(replies[9], /已启用/u)
    created = replies[9].match(/mem:\d+/u)[0]
    assert.equal(db.read(created).partition, '活跃')
    assert.equal(db.read(created).presentation, '普通')
    assert.equal(db.read(b).partition, '历史')
    assert.deepEqual(db.maintenance.residentIds(), [b])
    return turn(call('memory_search', {'分区': '活跃', '搜索范围': {'记录': ['梦中新建']}}),
      call('memory_read', {'记忆编号': pending}), call('memory_help', {}),
      call('memory_bad_review', {'记忆编号': a, '原因': '无权调用'}), mark(a, '暂无法判断', '专属疑点'), mark(b), mark(c))
  }, request => {
    const replies = request.messages.filter(item => item.role === 'tool').slice(-7).map(item => item.content[0].text)
    assert.match(replies[0], /记录：梦中新建/u)
    assert.doesNotMatch(replies[0], /本批未标/u)
    assert.match(replies[1], /管理 · 待启用/u)
    assert.match(replies[2], /搜索范围/u)
    assert.match(replies[3], /未知工具/u)
    return stop
  }]), {residentBudget: 5, tokenMeter})
  const {changes, progress} = db[internal].dreamingRecords()
  assert.equal(new Set(changes.map(row => row.round)).size, 1)
  assert.ok(changes.every(row => row.id && row.time && row.reason))
  const edit = changes.find(row => row.action === '修改')
  assert.deepEqual(edit.before, {key: '记录', value: ['甲', '乙', '乙', c]})
  assert.deepEqual(edit.after, {key: '记录', value: ['甲', '修复', '乙', c]})
  assert.equal(progress.find(row => row.id === a).note, '专属疑点')
  assert.deepEqual(db.read(a).content, {'记录': ['甲', '修复'], '内容标记': '甲记录'})
  const matching = await db.search({'分区': '历史', '搜索范围': {'记录': ['修复']}})
  assert.equal(matching.results[0].id, a)
  const removed = await db.search({'分区': '历史', '搜索范围': {'记录': [c]}})
  assert.deepEqual(removed.results, [])
  assert.equal(await run(db, () => assert.fail('dreaming creation must not re-trigger')), false)
})

test('R3-10 R3-14 · 查询一个编号、最近二十、范围总数和两端包含，读取仍为五条', async t => {
  const {open} = fixture(t)
  const db = open()
  const id = await active(db, {'正文': '不允许在评价返回中出现'})
  const empty = await active(db, {'场景': '无反馈'})
  for (let i = 0; i < 25; i++) {
    const retrievalId = 'retrieval-' + i
    const ratedAt = now - i * day
    if (i % 2) bad(db, id, retrievalId, ratedAt)
    else db.reviews.markGood({ids: [id], retrievalId, ratedAt, sessionId: 'good-session'})
  }
  assert.equal(db.reviews.recent(id).length, 5)
  const read = agentTools(db).find(tool => tool.name === 'memory_read')
  assert.equal((await read.run({'记忆编号': id})).match(/^评价 ·/gm).length, 5)
  const review = (id, extra) => call('memory_query_reviews', {'记忆编号': id, ...extra})
  await run(db, scripted([() => turn(review(id), review(id, {'起始时间': 'time:2026-12-04', '结束时间': 'time:2026-12-05'}),
    review(id, {'起始时间': 'time:2026-12-06T16:00:00+08:00', '结束时间': 'time:2026-12-06T16:00:00+08:00'}),
    review(id, {'结束时间': 'time:2026-10-01'}), review(empty), review([id]), review('mem:999'),
    review(id, {'起始时间': 'time:2026-12-05', '结束时间': 'time:2026-12-01'}), mark(id), mark(empty)),
  request => {
    const [recent, filtered, exact, outside, none, multi, missing, reversed] = request.messages
      .filter(item => item.role === 'tool').map(item => item.content[0].text)
    assert.equal(recent.match(/^评价 ·/gm).length, 20)
    assert.match(recent, /好评 13 · 差评 12 · 好评率 52%/u)
    assert.match(recent, /另有更早评价 5 条/u)
    assert.match(recent, /"sessionId":"private-review-session".*private-review-reason/u)
    assert.match(recent, /"sessionId":"good-session"/u)
    assert.doesNotMatch(recent, /不允许在评价返回中出现/u)
    assert.equal(filtered.match(/^评价 ·/gm).length, 2)
    assert.match(filtered, /好评 1 · 差评 1/u)
    assert.match(filtered, /2026-12-05.*\n评价 · .*2026-12-04/u)
    assert.equal(exact.match(/^评价 ·/gm).length, 1)
    assert.match(outside, /本段没有评价 · 段外另有 25 条/u)
    assert.equal(none, templates.noFeedback)
    assert.equal(JSON.parse(multi).ok, false)
    assert.match(JSON.parse(missing).reason, /不存在/u)
    assert.match(JSON.parse(reversed).reason, /评价时间范围/u)
    return stop
  }]))
})

test('R3-2 R3-4 R3-7 · 差评阈值可配，维护创建的向量失败沿用补算且不重做关联', async t => {
  const fake = fakeEmbedding()
  let offline = false
  const {open} = fixture(t, {embedding: {...fake, async embedDocuments(texts) {
    if (offline) throw Error('fixture temporarily offline')
    return fake.embedDocuments(texts)
  }}})
  const db = open()
  const id = await active(db, {'记录': '首轮已读'})
  await run(db, scripted([() => turn(mark(id))]))
  bad(db, id, 'first-bad')
  assert.equal(await run(db, () => assert.fail('bad-review threshold'), {minBad: 2}), false)
  bad(db, id, 'second-bad')
  offline = true
  await run(db, scripted([request => {
    assert.match(last(request), /近 7 天差评 2 次/u)
    return turn(call('memory_create', {'内容': {'记录': '先启用后补算'}}), mark(id))
  }]), {minBad: 2})
  assert.equal(db.read('mem:2').status, '已启用')
  assert.equal(db.read('mem:2').ready, false)
  assert.deepEqual(db.maintenance.workPage('relation_pending'), [])
  assert.deepEqual(db.maintenance.workPage('relation_vector_pending').map(row => row.id), ['mem:2'])
  offline = false
  assert.equal((await db.retry('mem:2')).ready, true)
  db.maintenance.relationVectorsReady('mem:2')
  assert.equal(await run(db, () => assert.fail('vector repair is not dreaming input')), false)
})

test('第 33 节 · 维护工具归一化追加、修改新旧值和删除值，保留说明原文', async t => {
  const db = fixture(t).open()
  const id = await active(db, {'引用': 'mem:1、mem:39', '说明': 'mem:1、mem:39 相关'})
  bad(db, id, 'section-33')
  const maintain = (action, key, value, original) => call('memory_maintain_entries', {
    '记忆编号': id, '操作': action, '键': key, '值': value, ...(original && {'原值': original}),
  })
  await run(db, scripted([
    () => turn(
      maintain('修改', '引用', ['mem:4、mem:5'], 'mem:1、mem:39'),
      maintain('追加', '引用', 'mem:6; mem:7'),
      maintain('删除', '引用', 'mem:4、mem:5'),
      maintain('修改', '说明', 'time:2023-05-18（约三周前）', 'mem:1、mem:39 相关'),
      maintain('追加', '引用', 'mem:6、mem:01'),
    ),
    request => {
      const replies = request.messages.filter(message => message.role === 'tool')
        .map(message => JSON.parse(message.content[0].text))
      assert.deepEqual(replies[0].before, ['mem:1', 'mem:39'])
      assert.deepEqual(replies[0].after, ['mem:4', 'mem:5'])
      assert.deepEqual(replies[1].after, ['mem:4', 'mem:5', 'mem:6', 'mem:7'])
      assert.deepEqual(replies[2].after, ['mem:6', 'mem:7'])
      assert.equal(replies[3].after, 'time:2023-05-18（约三周前）')
      assert.equal(replies[4].ok, false)
      assert.match(replies[4].reason, /mem:01.*不合法.*未保存.*mem:1/u)
      return stop
    },
  ]))
  assert.deepEqual(db.read(id).content, {'引用': ['mem:6', 'mem:7'], '说明': 'time:2023-05-18（约三周前）'})
})
