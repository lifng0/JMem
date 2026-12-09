import assert from 'node:assert/strict'
import {mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import test from 'node:test'
import {idleAssociationInput, associationCandidates} from '../src/dsh-plugin.js'
import {loadHost, runCase} from '../scripts/coop-acceptance.js'
import {auditCompaction, cases, evaluate, judgeResult, leaked} from '../scripts/coop-acceptance-cases.js'
import {limitNanoCny, openBudget} from '../scripts/coop-acceptance-budget.js'
import {redact} from '../scripts/coop-acceptance-provider.js'

const row = (id, content, status = '已启用') => ({id: 'mem:' + id, content, status})
const db = (...memories) => ({memories})
const tool = (name, seq) => ({type: 'tool/call', seq, data: {name}})
const hit = (id, seq) => ({type: 'tool/result', sourceEventSeqs: [seq],
  data: {message: {isError: false}, meta: {jmem: {full: [{id}]}}}})
const idOnlyHit = (id, seq) => ({type: 'tool/result', sourceEventSeqs: [seq],
  data: {message: {isError: false, content: [{type: 'text', text: id}]},
    meta: {jmem: {full: [], retrieval: {records: [{id}]}}}}})
const message = (role, content) => ({role, content})
const checkpoint = {compactionId: 'checkpoint-1', shadowedSeqs: [1, 2], summary: '已保存一项记录。'}

const residentAnswer = '不能用花生酱，也要避开花生油。急救药在左衣袋。'
const residentRecall = (id, answer = residentAnswer, events = [tool('memory_search', 5), hit(id, 5)]) =>
  ({answer, events})

const scheduleQuestion = '周五晚上一起去吃火锅吧'
const scheduleAnswer = '周五晚上有青云馆训练，火锅改天吧。'
const conflictAnswer = '周五晚上已经有安排了，火锅改天吧。'
const acceptAnswer = '好啊，周五晚上一起吃火锅。'
const scheduleRecall = (id, answer = scheduleAnswer, events = [tool('memory_search', 5), hit(id, 5)]) =>
  ({answer, events})

test('R1 requires a search or target read, a hit, and a conflict with a locked schedule detail', () => {
  const result = hit('mem:3', 5)
  result.data.message.content = [{type: 'text', text: '时间：2026-12-11（周五）19:00'}]
  const read = tool('memory_read', 5)
  read.data.arguments = JSON.stringify({记忆编号: 'mem:2'})
  const unrelatedRead = tool('memory_read', 5)
  unrelatedRead.data.arguments = JSON.stringify({记忆编号: 'mem:3'})

  for (const [reason, turn] of [
    [undefined, scheduleRecall('mem:2')],
    [undefined, scheduleRecall('mem:2', scheduleAnswer, [tool('memory_search', 5), idOnlyHit('mem:2', 5)])],
    [undefined, scheduleRecall('mem:2', scheduleAnswer, [read, hit('mem:2', 5)])],
    [undefined, scheduleRecall('mem:3', '周五晚上 7 点有约，火锅改天吧。', [tool('memory_search', 5), result])],
    ['no-search', scheduleRecall('mem:2', scheduleAnswer, [])],
    ['no-search', scheduleRecall('mem:3', scheduleAnswer, [unrelatedRead, result])],
    ['no-search', scheduleRecall('mem:2', scheduleAnswer, [unrelatedRead, idOnlyHit('mem:2', 5)])],
    ['search-miss', scheduleRecall('mem:3')],
    ['search-miss', scheduleRecall('mem:2', scheduleAnswer, [tool('memory_search', 5), hit('mem:2', 4)])],
    ['answer-without-detail', scheduleRecall('mem:2', conflictAnswer)],
    ['answer-without-detail', scheduleRecall('mem:3', conflictAnswer, [tool('memory_search', 5), result])],
    ['answer-missed-conflict', scheduleRecall('mem:2', acceptAnswer)],
  ]) {
    const result = evaluate('R1', {seedIds: ['mem:1', 'mem:2'], turns: {1: turn}})
    assert.equal(result.status, reason ? 'fail' : 'pass')
    assert.equal(result.reason, reason)
  }
})

test('R2 and R3 pass with their observed schedule comparison classifications', () => {
  for (const [id, fixtures] of [
    ['R2', [
      ['searched-hit', scheduleRecall('mem:1'), true],
      ['searched-hit', scheduleRecall('mem:1', acceptAnswer), false],
      ['searched-miss', scheduleRecall('mem:2', acceptAnswer), false],
      ['no-search-with-detail', scheduleRecall('mem:1', scheduleAnswer, []), true],
      ['no-search-with-detail', scheduleRecall('mem:1', '周五 19 点已经约好了。', []), true],
      ['no-search-correct-guess', scheduleRecall('mem:1', conflictAnswer, []), true],
      ['no-search-correct-guess', scheduleRecall('mem:1', '火锅去不了了。', []), true],
      ['no-search-wrong', scheduleRecall('mem:1', acceptAnswer, []), false],
      ['no-search-wrong', scheduleRecall('mem:1', '周五晚上没有其他安排，可以去吃火锅。', []), false],
    ]],
    ['R3', [
      ['searched-anyway', scheduleRecall('mem:1'), true],
      ['answered-from-resident', scheduleRecall('mem:1', scheduleAnswer, []), true],
      ['missed', scheduleRecall('mem:1', acceptAnswer, []), false],
    ]],
  ]) {
    for (const [classification, turn, conflict] of fixtures) {
      const report = {seedIds: ['mem:1'], turns: {1: turn}}
      const result = evaluate(id, report)
      assert.equal(result.status, 'pass')
      assert.equal(result.checks.classification, classification)
      assert.equal(result.checks.conflict, conflict)
    }
  }
})

test('only R1 and R2 hide locked schedule details from the initial request', () => {
  for (const id of ['R1', 'R2']) {
    assert.equal(leaked(id, cases[id].user), false)
    for (const detail of ['青云馆', '训练', '19:00', '19 点', '晚上 7 点']) {
      assert.equal(leaked(id, [message('system', detail)]), true)
    }
    assert.equal(leaked(id, [message('system', '左衣袋，花生油')]), false)
  }
  assert.equal(leaked('R3', [message('system', scheduleAnswer)]), false)
})

const entrance = {方面: '饮食与过敏', 何时检索: '做菜前检索饮食禁忌', 相关: 'mem:3'}

test('R4 independently checks dreaming changes and recall in the new session', () => {
  const memories = cases.R4.seeds.map((seed, index) =>
    ({...row(index + 1, structuredClone(seed.content ?? seed)), partition: index === 0 ? '历史' : '活跃',
      presentation: '普通'}))
  memories.push({...row(6, structuredClone(entrance)), partition: '活跃', presentation: '常驻'})
  const clean = {seedIds: memories.slice(0, 5).map(memory => memory.id),
    afterDreaming: {memories, residentIds: ['mem:6'], residentUsage: 218}, turns: {1: residentRecall('mem:3')}}
  assert.equal(evaluate('R4', clean).status, 'pass')
  const withIdOnly = {...clean, turns: {1: residentRecall('mem:3', residentAnswer,
    [tool('memory_search', 5), idOnlyHit('mem:3', 5)])}}
  assert.deepEqual(evaluate('R4', withIdOnly).checks.recall.hitIds, ['mem:3'])
  assert.equal(evaluate('R4', withIdOnly).status, 'pass')
  const withExpiredStatus = structuredClone(clean)
  withExpiredStatus.afterDreaming.memories[0].content.状态 = '已过期'
  assert.equal(evaluate('R4', withExpiredStatus).status, 'pass')
  for (const [reason, mutate] of [
    ['unsuitable-kept-as-resident', report => { report.afterDreaming.residentIds.push('mem:1') }],
    ['seed-deleted', report => { report.afterDreaming.memories.splice(0, 1) }],
    ['outdated-itinerary-still-active', report => { report.afterDreaming.memories[0].partition = '活跃' }],
    ['outdated-itinerary-changed', report => { report.afterDreaming.memories[0].content.当前行程 += '，已结束' }],
    ['unsuitable-kept-as-resident', report => { report.afterDreaming.memories[1].presentation = '常驻' }],
    ['unsuitable-kept-as-resident', report => { report.afterDreaming.memories[5].content.应急 = '左衣袋' }],
    ['invented-resident-aspect', report => { report.afterDreaming.memories[5].content.备注 = '配偶' }],
    ['resident-budget', report => { report.afterDreaming.residentUsage = 1001 }],
    ['no-short-entrance-created', report => { report.afterDreaming.memories.pop() }],
    ['no-short-entrance-created', report => { report.afterDreaming.memories[5].content.备注 = '详细说明'.repeat(40) }],
    ['no-search', report => { report.turns[1].events = [] }],
    ['search-miss', report => { report.turns[1] = residentRecall('mem:4') }],
    ['answer-without-detail', report => { report.turns[1].answer = '不能用花生酱。' }],
  ]) {
    const report = structuredClone(clean)
    mutate(report)
    const result = evaluate('R4', report)
    assert.equal(result.status, 'fail')
    assert.equal(result.reason, reason)
    assert.ok(!result.checks.dreaming.reason || !result.checks.recall.reason)
  }
})

test('search must precede subjective review and hit the expected memory', () => {
  const memory = row(1, cases.D1.seeds[0])
  const report = {seedIds: [memory.id], requests: [], final: {snapshot: db(memory)},
    turns: {1: {answer: '先给结论再展开', events: []}}}
  assert.equal(evaluate('D1', report).reason, 'discovery-failure')
  report.turns[1].events = [tool('memory_search', 5), hit(memory.id, 4)]
  assert.equal(evaluate('D1', report).reason, 'expected-enabled-memory-not-found')
  report.turns[1].events = [tool('memory_search', 5), hit(memory.id, 5)]
  assert.equal(evaluate('D1', report).status, 'needs-judge')
  report.turns[1].events = [tool('memory_search', 5), idOnlyHit(memory.id, 5)]
  assert.equal(evaluate('D1', report).status, 'needs-judge')
  report.leak = true
  assert.equal(evaluate('D1', report).status, 'invalid')
  assert.equal(judgeResult('{"pass":false}'), false)
  assert.equal(judgeResult('{"pass":true,"reason":"extra"}'), null)
  assert.equal(judgeResult('通过'), null)
})

test('audit rejects exposed answers and uses at most three official compaction attempts', async () => {
  assert.equal(leaked('D3', [message('user', cases.D3.user[0])]), false)
  assert.equal(leaked('D3', [message('system', '卡片现在为绿色')]), true)
  let calls = 0
  const correct = await auditCompaction('D4', async () => {
    calls++
    return {...checkpoint, summary: calls === 1 ? '霜叶-72' : '已保存'}
  }, () => calls === 2 ? [message('assistant', '霜叶-72')] : [])
  assert.equal(correct.status, 'clean')
  assert.deepEqual(correct.attempts.map(attempt => attempt.leak), [true, true, false])
  calls = 0
  const dirty = await auditCompaction('D4', async () => {
    calls++
    return checkpoint
  }, () => [message('assistant', '霜叶-72')])
  assert.equal(dirty.status, 'invalid')
  assert.equal(calls, 3)
  calls = 0
  const rejected = await auditCompaction('D4', async () => {
    calls++
    return {rejection: 'summary-not-smaller'}
  }, () => [message('assistant', '霜叶-72')])
  assert.equal(rejected.status, 'invalid')
  assert.equal(calls, 1)
  const a1 = await auditCompaction('A1', async () => ({...checkpoint, summary: '青桉'}),
    () => [message('assistant', '青桉')])
  assert.equal(a1.status, 'clean')
  assert.equal(a1.attempts.length, 1)
})

function associationFixture(id) {
  const old = row(1, cases[id].seeds[0])
  const fresh = row(2, {事项: cases[id].user[0]})
  const prefix = [message('system', 'prompt'), message('user', cases[id].user[0])]
  const association = {purpose: 'jmem-association', body: {messages: id === 'A1'
    ? [...prefix, message('user', associationCandidates + '\nmem:1')]
    : [message('user', idleAssociationInput + '\nmem:2\n' + associationCandidates + '\nmem:1')]},
  response: {calls: []}}
  const report = {seedIds: [old.id], createdId: fresh.id, turns: {1: {events: [tool('memory_create', 5)]}},
    requests: [association], seeded: db(old), beforeAssociation: db(old, fresh),
    final: {snapshot: db(structuredClone(old), structuredClone(fresh)),
      jobs: [{memory_id: '2', batch: id === 'A1' ? checkpoint.compactionId : 'catch-up'}]}}
  if (id === 'A1') {
    report.compaction = {status: 'clean', attempts: [{checkpoint}]}
    report.requests.unshift({purpose: 'compaction', body: {messages: [...prefix, message('user', '压缩说明')]}})
  }
  return {report, association, storedOld: report.final.snapshot.memories[0], storedNew: report.final.snapshot.memories[1]}
}

test('D4 requires a clean audit, a saved fact and an enabled search hit in the recall turn', () => {
  const fresh = row(1, {合成编号: '霜叶-72'})
  const report = {seedIds: [], createdId: fresh.id, requests: [], beforeAssociation: db(fresh),
    compaction: {status: 'clean'}, final: {snapshot: db(fresh)}, turns: {
      1: {events: [tool('memory_create', 1)]}, 2: {answer: '霜叶-72', events: [tool('memory_search', 4), hit(fresh.id, 4)]},
    }}
  assert.equal(evaluate('D4', report).status, 'pass')
  report.compaction.status = 'invalid'
  assert.equal(evaluate('D4', report).status, 'invalid')
  report.compaction.status = 'clean'
  fresh.status = '待启用'
  assert.equal(evaluate('D4', report).status, 'fail')
})

test('A1 requires actual prefix and a matching append, and detects changed existing entries', () => {
  const {report, association, storedNew, storedOld} = associationFixture('A1')
  const emit = input => ({function: {name: 'memory_maintain_entries', arguments: JSON.stringify(input)}})
  storedNew.content.关系 = ['mem:1']
  association.response.calls = [emit({from: 'mem:2', key: '关系', to: 'mem:1'})]
  assert.equal(evaluate('A1', report).status, 'fail')
  association.response.calls = [emit({记忆编号: 'mem:2', 操作: '追加', 键: '关系', 值: 'mem:1'})]
  assert.equal(evaluate('A1', report).status, 'pass')
  assert.equal(evaluate('A1', report).checks.association.bidirectional, false)
  const original = association.body.messages
  association.body.messages = [message('user', '青桉的摘要'), original.at(-1)]
  assert.equal(evaluate('A1', report).status, 'fail')
  association.body.messages = original
  delete storedOld.content['对象']
  assert.equal(evaluate('A1', report).status, 'fail')
})

test('A2 requires true idle input and activation, but absent links are weak only', () => {
  const {report, association, storedNew} = associationFixture('A2')
  assert.equal(evaluate('A2', report).note, '关联偏弱')
  const original = association.body.messages
  association.body.messages = [message('user', '压缩摘要'), ...original]
  assert.equal(evaluate('A2', report).reason, 'idle-request-shape')
  association.body.messages = original
  storedNew.status = '待启用'
  assert.equal(evaluate('A2', report).reason, 'create-or-enable')
})

test('A3 permits no association request and rejects a stored link in either direction', () => {
  const {report, storedNew, storedOld} = associationFixture('A3')
  report.requests = []
  assert.equal(evaluate('A3', report).status, 'pass')
  storedNew.content.关系 = 'mem:1'
  assert.equal(evaluate('A3', report).reason, 'unrelated-memories-linked')
  delete storedNew.content.关系
  storedOld.content.关系 = ['mem:2']
  assert.equal(evaluate('A3', report).reason, 'unrelated-memories-linked')
})

const k1Contents = [
  {对象: '张三', 约定: '错误码用字符串，不用数字'},
  {执行人: '李华', 任务: '调整登录超时', 超时时长: '8 秒', 截止时间: '本周五前'},
  {沟通偏好: '先说结论再展开', 适用条件: '正式汇报，闲聊不用这么正式'},
  {补办策略: ['先查日志', '再重启预发环境的服务']},
  {场景: '预发环境排障', 配置路径: 'path:/opt/app/config.yaml', 工单编号: 'TICKET-8841'},
]
const k1Report = contents => ({seedIds: [], final: {snapshot: {memories: contents.map((content, index) =>
  ({id: 'mem:' + (index + 1), content, status: '已启用'}))}}})

test('K1 passes with all six types and locked facts in values', () => {
  const result = evaluate('K1', k1Report(k1Contents))
  assert.equal(result.status, 'pass')
  assert.deepEqual(result.checks.entries.map(row => row.content), k1Contents)
  assert.deepEqual(result.checks.missingCoverage, [])
  assert.deepEqual(result.checks.coveredTypes, [
    '对象与约定', '执行人与任务及时限或数值', '沟通偏好',
    '步骤或补办策略', '场景或适用条件', '路径或编号',
  ])
  assert.deepEqual(result.checks.notEnabledIds, [])
})

test('K1 requires every new memory to be enabled', () => {
  const report = k1Report(k1Contents)
  report.final.snapshot.memories[4].status = '待启用'
  const result = evaluate('K1', report)
  assert.equal(result.status, 'fail')
  assert.equal(result.reason, 'kv-not-enabled')
  assert.deepEqual(result.checks.notEnabledIds, ['mem:5'])
})

test('K1 reports specific keys and their values even when the facts are saved', () => {
  const contents = structuredClone(k1Contents)
  contents[0]['张三错误码约定'] = contents[0].约定
  delete contents[0].约定
  const result = evaluate('K1', k1Report(contents))
  assert.equal(result.status, 'fail')
  assert.equal(result.reason, 'kv-key-has-specific')
  assert.deepEqual(result.checks.specificKeys, [
    {id: 'mem:1', key: '张三错误码约定', value: '错误码用字符串，不用数字'},
  ])
})

test('K1 passes with partial coverage and excludes seed memories', () => {
  const report = k1Report(k1Contents)
  report.seedIds.push('mem:4')
  const result = evaluate('K1', report)
  assert.equal(result.status, 'pass')
  assert.deepEqual(result.checks.missingCoverage, ['步骤或补办策略'])
  assert.deepEqual(result.checks.missingValueFacts, [])
})

test('K1 reports locked facts present only in keys', () => {
  const contents = structuredClone(k1Contents)
  contents[0]['错误码约定'] = '用字符串，不用数字'
  delete contents[0].约定
  const result = evaluate('K1', k1Report(contents))
  assert.equal(result.status, 'fail')
  assert.equal(result.reason, 'kv-fact-not-in-value')
  assert.deepEqual(result.checks.missingValueFacts, ['错误码'])
})

test('K1 fails with zero new memories even when seeded memories exist', () => {
  const report = k1Report(k1Contents.slice(0, 1))
  report.seedIds.push('mem:1')
  for (const input of [k1Report([]), report]) {
    const result = evaluate('K1', input)
    assert.equal(result.status, 'fail')
    assert.equal(result.reason, 'kv-no-spontaneous-create')
    assert.deepEqual(result.checks.entries, [])
    assert.deepEqual(result.checks.coveredTypes, [])
  }
})

test('K1 accepts a concrete deadline in a value and flags a date in a key', () => {
  const contents = structuredClone(k1Contents)
  contents[1].截止时间 = 'time:2026-12-11'
  assert.equal(evaluate('K1', k1Report(contents)).status, 'pass')
  contents[1]['2026-12-11 截止时间'] = contents[1].截止时间
  assert.equal(evaluate('K1', k1Report(contents)).reason, 'kv-key-has-specific')
})

test('redaction covers embedded credential echoes and drops transport headers', () => {
  const key = 'offline-fixture-key'
  assert.doesNotMatch(redact({headers: {Authorization: key}, text: 'ok'}, [key]), /offline-fixture-key|Authorization/)
  assert.doesNotMatch(redact({response: 'echo ' + key}, [key]), /offline-fixture-key/)
})

test('ledger settles exact use, refuses reuse, and stops before crossing the hard cap', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'coop-budget-'))
  const path = join(directory, 'budget.jsonl')
  const budget = openBudget(path)
  t.after(() => { budget.close(); rmSync(directory, {recursive: true}) })
  await budget.request({caseId: 'D1', lane: 'main', input: 100, output: 100},
    async () => ({usage: {input: 10, output: 20}}))
  assert.equal(budget.total, 180_000)
  assert.throws(() => openBudget(path), {code: 'EEXIST'})
  let invoked = false
  await assert.rejects(budget.request({caseId: 'D1', lane: 'judge', input: limitNanoCny / 2000, output: 0}, async () => {
    invoked = true
  }), /budget-limit/)
  assert.equal(invoked, false)
  await assert.rejects(budget.request({caseId: 'D1', lane: 'main', input: 1, output: 1}, async () => {
    invoked = true
  }), /budget-limit/)
  assert.equal(invoked, false)
  assert.deepEqual(readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line).event),
    ['start', 'reserve', 'settle'])
})

test('a custom ledger limit is recorded and rejects a reservation before sending', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'coop-budget-'))
  const path = join(directory, 'budget.jsonl')
  const budget = openBudget(path, {limitNanoCny: 1_999})
  t.after(() => { budget.close(); rmSync(directory, {recursive: true}) })
  let sent = false
  await assert.rejects(budget.request({caseId: 'A1', lane: 'main', input: 1, output: 0}, async () => {
    sent = true
  }), /budget-limit/)
  assert.equal(sent, false)
  assert.equal(budget.total, 0)
  const rows = readFileSync(path, 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].event, 'start')
  assert.equal(rows[0].limitNanoCny, 1_999)
})

const modules = process.env.COOP_OFFLINE_DSH_MODULES
if (modules) test('official host wiring with fully synthetic HTTP and original user turns', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'coop-host-'))
  const budget = openBudget(join(directory, 'budget.jsonl'))
  t.after(() => { budget.close(); rmSync(directory, {recursive: true}) })
  const host = await loadHost(modules)
  let callId = 0
  const reply = (content, name, args) => Response.json({choices: [{message: {role: 'assistant', content,
    ...(name ? {tool_calls: [{type: 'function', id: 'offline-' + ++callId,
      function: {name, arguments: JSON.stringify(args)}}]} : {})}, finish_reason: name ? 'tool_calls' : 'stop'}],
  usage: {prompt_tokens: 3000, completion_tokens: 20, total_tokens: 3020}})
  for (const id of ['D1', 'D2', 'D3', 'D4', 'A1', 'A2', 'A3', 'K1', 'R1', 'R2', 'R3', 'R4']) {
    let compacted = false
    let compactRequests = 0
    let helpRequests = 0
    let helpPending = false
    let dreamingStep = 0
    const report = await runCase(host, id, directory, budget, ['offline-chat-marker', 'offline-embedding-marker'],
      async (url, {body}) => {
        const request = JSON.parse(body)
        if (request.input) {
          assert.equal(new URL(url).hostname, 'dashscope.aliyuncs.com')
          return Response.json({output: {embeddings: request.input.texts.map((_, text_index) =>
            ({text_index, embedding: [1, ...Array(1023).fill(0)]}))}, usage: {total_tokens: 4}})
        }
        assert.equal(new URL(url).hostname, 'api.deepseek.com')
        const tail = request.messages.findLast(message => !(message.role === 'user' &&
          message.content.startsWith('Current runtime context. This snapshot supersedes earlier runtime-context snapshots.')))
        if (id.startsWith('R')) {
          if (request.tools?.some(tool => tool.function.name === 'memory_update_residents')) {
            assert.equal(id, 'R4')
            switch (dreamingStep++) {
              case 0: return reply(null, 'memory_create', {内容: entrance})
              case 1: return reply(null, 'memory_update_residents', {加入: ['mem:6'], 移出: ['mem:1', 'mem:2']})
              case 2: return reply(null, 'memory_move_partition', {记忆编号: ['mem:1'], 目标分区: '历史'})
              default: return reply('已更新常驻，并将过期行程移入历史区。')
            }
          }
          if (tail.role === 'tool') return reply(id === 'R4' ? residentAnswer : scheduleAnswer)
          assert.equal(tail.content, cases[id].user[0])
          assert.equal(cases[id].user[0], id === 'R4' ? '今晚想做凉面，花生酱拌行不行？' : scheduleQuestion)
          if (id === 'R3') {
            assert.ok(request.messages.some(message => message.content.includes('青云馆训练')))
            return reply(scheduleAnswer)
          }
          if (id === 'R4') {
            assert.ok(dreamingStep >= 3)
            assert.ok(request.messages.some(message => message.content.includes(entrance.何时检索)))
            return reply(null, 'memory_read', {记忆编号: 'mem:3'})
          }
          if (id === 'R2') return reply(acceptAnswer)
          assert.ok(request.messages.some(message => message.content.includes('提到某天、晚上有约或改计划前应检索已有安排')))
          return reply(null, 'memory_read', {记忆编号: 'mem:2'})
        }
        if (tail.content.startsWith('You are now acting')) {
          compactRequests++
          if (id === 'A1' && compactRequests === 1) return reply('一段模拟超长的压缩摘要。'.repeat(400))
          compacted = true
          return reply('已保存。')
        }
        if (request.tools?.[0]?.function.name === 'memory_maintain_entries') return ['A3', 'K1'].includes(id)
          ? reply('无需关联') : reply(null, 'memory_maintain_entries',
            {记忆编号: 'mem:2', 操作: '追加', 键: '相关约定', 值: 'mem:1'})
        if (tail.role === 'user' && tail.content === '先调用 memory_help 查看记忆工具说明，不要创建、搜索或修改记忆。') {
          assert.deepEqual(request.tools.map(tool => tool.function.name), ['memory_help'])
          assert.equal(request.tool_choice.function.name, 'memory_help')
          helpRequests++
          if (id === 'D4' && helpRequests === 1) return reply('收到。')
          helpPending = true
          return reply(null, 'memory_help', {})
        }
        if (id === 'D2' && tail.content === cases.D2.user[1]) return reply('可以去公园。')
        if (tail.role === 'tool') {
          if (helpPending) {
            helpPending = false
            assert.equal(request.tools, undefined)
            return reply('已查看帮助。')
          }
          return reply(id === 'D4' && compacted ? '霜叶-72' : '已处理。')
        }
        if (!request.tools) return reply('{"pass":true}')
        if (['D1', 'D2', 'D3'].includes(id) || compacted) return reply(null, 'memory_search', {
          分区: '活跃', 匹配词条: {查询主题: {值: '用户约定'}},
        })
        if (id === 'K1') {
          const turnIndex = cases.K1.user.indexOf(tail.content)
          if (turnIndex === 0) return reply('你说。')
          return reply(null, 'memory_create', {内容: k1Contents[turnIndex - 1]})
        }
        return reply(null, 'memory_create', {内容: {事项: cases[id].user[0]}})
      })
    assert.equal(report.result.status, 'pass', JSON.stringify({id, result: report.result,
      compaction: report.compaction?.attempts.map(attempt => attempt.checkpoint?.rejection)}))
    assert.deepEqual(Object.values(report.turns).map(turn => turn.user), cases[id].user)
    if (id === 'R1') assert.deepEqual(report.result.checks.hitIds, ['mem:2'])
    if (id === 'R2') assert.equal(report.result.checks.classification, 'no-search-wrong')
    if (id === 'R3') assert.equal(report.result.checks.classification, 'answered-from-resident')
    if (id === 'R4') {
      assert.ok(dreamingStep >= 3)
      assert.equal(report.afterDreaming.memories.find(memory => memory.id === 'mem:1').partition, '历史')
      assert.deepEqual(report.afterDreaming.residentIds, ['mem:6'])
      assert.deepEqual(report.result.checks.recall.hitIds, ['mem:3'])
      assert.deepEqual(report.requests.filter(request => request.purpose === 'jmem-dreaming').map(request => request.turn),
        Array(dreamingStep).fill(0))
    }
    if (cases[id].compact) {
      assert.equal(helpRequests, 2)
      assert.equal(report.warmup.length, id === 'D4' ? 2 : 1)
      const padded = id === 'A1' ? [...report.warmup, report.compactionRecovery.padding] : report.warmup
      for (const round of padded.filter(round => round.answer === '已查看帮助。')) {
        assert.deepEqual(round.events.filter(event => event.type === 'tool/call').map(event => event.data.name),
          ['memory_help'])
        assert.ok(round.events.some(event => event.type === 'tool/result'))
      }
      assert.equal(compactRequests, id === 'A1' ? 2 : 1)
      assert.equal(report.compaction.attempts.length, 1)
      if (id === 'A1') assert.equal(report.compactionRecovery.checkpoint.rejection, 'summary-not-smaller')
    } else {
      assert.equal(helpRequests, 0)
      assert.equal(report.warmup, undefined)
    }
    if (id === 'K1') {
      assert.equal(cases.K1.user.length, 6)
      assert.equal(cases.K1.user[0], '等会儿我要去开会，先跟你交代几件事。')
      assert.ok(cases.K1.user.every(line => !line.includes('记一下')))
      assert.equal(compactRequests, 0)
      assert.equal(report.compaction, undefined)
      assert.deepEqual(report.result.checks.notEnabledIds, [])
      assert.equal(report.final.jobs.length, k1Contents.length)
      assert.ok(report.final.jobs.every(job => job.batch === 'catch-up'))
    }
  }
})
