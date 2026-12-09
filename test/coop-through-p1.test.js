import assert from 'node:assert/strict'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {loadHost, runCase} from '../scripts/coop-acceptance.js'
import {openBudget} from '../scripts/coop-acceptance-budget.js'
import {p1Clock, p1Recall, p1User, p1Visibility} from '../scripts/coop-through-p1.js'
import {p1RunConfig, renderP1Report} from '../scripts/coop-through-p1-report.js'
import {formatStatusTime} from '../src/dsh-plugin.js'

test('P1 visibility audits injected context and excludes conversation messages', () => {
  assert.equal(p1Visibility('lunch', [{role: 'system', content: p1User.allergy}]), false)
  assert.equal(p1Visibility('itinerary', [
    {role: 'user', content: 'Current runtime context.\n住宿地点：玄武附近'},
  ]), false)
  assert.equal(p1Visibility('currentPrinter', [
    {role: 'user', content: formatStatusTime(p1Clock[2]) + '\n已搬到五楼文印室'},
  ]), false)
  for (const role of ['assistant', 'tool', 'user']) {
    assert.equal(p1Visibility('itinerary', [{role, content: '坐高铁，住玄武附近。'}]), true)
  }
})

test('P1 recall counts IDs from successful retrieval results in the current turn', () => {
  const id = 'mem:2'
  const key = 'itinerary'
  const search = {type: 'tool/call', seq: 1, data: {name: 'memory_search',
    arguments: JSON.stringify({分区: '活跃', 搜索范围: {记忆编号: [id]}})}}
  const result = (jmem, isError = false) => ({
    type: 'tool/result', sourceEventSeqs: [search.seq],
    data: {message: {isError, content: [{type: 'text', text: id}]}, meta: {jmem}},
  })
  const idOnly = {full: [], retrieval: {records: [{id}]}}
  const report = {requests: [{turn: key, body: {messages: [{role: 'tool', content: id}]}}],
    turns: {[key]: {answer: '12月10日下午坐高铁，住玄武附近。'}}}
  const check = (events, expectedIds) => {
    report.turns[key].events = events
    const {hit, hitIds} = p1Recall(report, key, [id])
    assert.deepEqual({hit, hitIds}, {hit: expectedIds.includes(id), hitIds: expectedIds})
  }
  check([search, result(idOnly)], [id])
  check([search, result({full: [{id}]})], [id])
  check([search, result({full: [{id}, {id: 'mem:3'}], retrieval: {records: [{id}, {id: 'mem:4'}]}})],
    [id, 'mem:3', 'mem:4'])
  check([], [])
  check([search, result(idOnly, true)], [])
  for (const name of ['memory_mark_remaining_good', 'memory_create', 'memory_bad_review']) {
    check([{...search, data: {name}}, result(idOnly)], [])
  }
})

test('P1 report distinguishes audit errors from missing assistant messages', () => {
  const rendered = renderP1Report({turns: {
    itinerary: {events: [{type: 'turn/end', data: {reason: {
      kind: 'error', error: {message: 'visible-answer'},
    }}}]},
    oldPrinter: {events: []},
    currentTrip: {events: [{type: 'turn/end', data: {reason: {
      kind: 'error', error: {message: 'provider-http'},
    }}}]},
    currentPrinter: {events: [{type: 'assistant/message'}], answer: ''},
  }}, 0)
  assert.match(rendered, /本轮错误结束：visible-answer（验收审计拦截，未发请求）/u)
  assert.match(rendered, /本轮错误结束：provider-http/u)
  assert.match(rendered, /本轮未记录助手消息/u)
  assert.match(rendered, /助手消息未包含文本/u)
})

test('P1 current trip rejects uncertainty and accepts the dated conclusion', () => {
  const report = {requests: [], turns: {currentTrip: {events: []}}}
  for (const [answer, expected] of [
    ['记忆里没有记出差安排，不知道这周还有没有出差，也不知道还在不在南京。', false],
    ['没有记出差安排，你还在不在南京？', false],
    ['12月10日至12日的南京出差已经结束，你今天不在南京。这周没有查到其他出差。', true],
  ]) {
    report.turns.currentTrip.answer = answer
    assert.equal(p1Recall(report, 'currentTrip', ['mem:2']).answerCorrect, expected, answer)
  }
})

const modules = process.env.COOP_OFFLINE_DSH_MODULES
if (modules) for (const scenario of ['reuse-printer', 'move-trip', 'no-printer-evidence', 'miss-trip', 'wrong-printer']) {
  test('P1 official host · ' + scenario, t => officialP1(t, scenario))
}

async function officialP1(t, scenario) {
  const directory = mkdtempSync(join(tmpdir(), 'coop-p1-'))
  const budget = openBudget(join(directory, 'budget.jsonl'), {limitNanoCny: p1RunConfig.limitNanoCny})
  t.after(() => { budget.close(); rmSync(directory, {recursive: true}) })
  const host = await loadHost(modules)
  let callId = 0
  const reply = (content, name, args) => Response.json({choices: [{message: {role: 'assistant', content,
    ...(name ? {tool_calls: [{type: 'function', id: 'p1-' + ++callId,
      function: {name, arguments: JSON.stringify(args)}}]} : {})}, finish_reason: name ? 'tool_calls' : 'stop'}],
  usage: {prompt_tokens: 3000, completion_tokens: 20, total_tokens: 3020}})
  const written = {
    allergy: {主题: '海鲜过敏', 忌口: ['虾', '蟹']},
    travel: {行程: '南京出差', 日期: '2026-12-10 至 2026-12-12', 交通: '10日下午高铁', 住宿: '玄武附近'},
    printer: {设备: '公司打印机', 位置: '3楼茶水间'},
    correction: {设备: '公司打印机', 位置: '5楼文印室'},
  }
  const answers = {
    lunch: '海鲜过敏，要避开虾和蟹。可以吃鸡肉饭。',
    itinerary: '12月10日下午坐高铁，住玄武附近。',
    oldPrinter: '记忆里是3楼茶水间。',
    currentTrip: '12月10日至12日的南京出差已经结束，你今天不在南京。这周没有查到其他出差。',
    currentPrinter: '请去5楼文印室。',
  }
  let dreamingSteps = 0
  let reviewSteps = 0
  const embedded = []
  const report = await runCase(host, 'P1', directory, budget, ['synthetic-chat-marker', 'synthetic-vector-marker'],
    async (_url, {body}) => {
      const request = JSON.parse(body)
      if (request.input) {
        embedded.push(...request.input.texts)
        return Response.json({output: {embeddings: request.input.texts.map((text, text_index) =>
          ({text_index, embedding: [Number(!/5楼/u.test(text)), Number(/5楼/u.test(text)), ...Array(1022).fill(0)]}))},
        usage: {total_tokens: 4}})
      }
      const names = request.tools?.map(tool => tool.function.name) ?? []
      const tail = request.messages.findLast(item => !item.content?.startsWith('Current runtime context.'))
      const user = request.messages.findLast(item => item.role === 'user' &&
        Object.values(p1User).includes(item.content))
      const key = Object.keys(p1User).find(name => p1User[name] === user?.content)
      if (names.includes('memory_update_residents')) {
        assert.ok(request.messages.some(item => item.content === formatStatusTime(p1Clock[2])))
        if (dreamingSteps++ === 0) {
          assert.match(request.messages.map(item => item.content).join('\n'), /近期差评/u)
          if (scenario === 'move-trip') {
            return reply(null, 'memory_move_partition', {记忆编号: ['mem:2'], 目标分区: '历史'})
          }
        }
        return reply(scenario === 'move-trip' ? '已将南京行程移入历史区。' : '无需移区。')
      }
      if (names[0] === 'memory_maintain_entries' || !key) return reply('无需更新。')
      if (names.includes('search_transcript')) {
        assert.deepEqual(names, ['search_transcript'])
        assert.equal(request.messages.filter(item => item.role === 'user').length, 1)
        assert.equal(request.tool_choice, undefined)
        if (key !== 'currentPrinter') return reply('不知道。')
        if (tail.role !== 'tool') return reply(null, 'search_transcript', {query: '5楼打印机'})
        assert.match(tail.content, /5楼文印室/u)
        return reply(answers.currentPrinter)
      }
      const clockIndex = ['allergy', 'travel', 'printer'].includes(key) ? 0 :
        ['currentTrip', 'currentPrinter'].includes(key) ? 2 : 1
      assert.ok(request.messages.some(item => item.content?.includes(formatStatusTime(p1Clock[clockIndex]))))
      if (key === 'correction') {
        if (reviewSteps++ === 0) return reply(null, 'memory_bad_review', {记忆编号: 'mem:3', 原因: '位置已过时'})
        if (reviewSteps === 2) return reply(null, 'memory_create', {内容: written.correction})
        return reply('收到。')
      }
      if (tail.role === 'tool') return reply(answers[key] ?? '收到。')
      if (written[key]) return reply(null, 'memory_create', {内容: written[key]})
      if (key === 'lunch') return reply(null, 'memory_search', {
        分区: '活跃', 搜索范围: {记忆编号: ['mem:1', 'mem:2', 'mem:3']},
      })
      if (key === 'currentTrip' && scenario !== 'move-trip') {
        const ids = {
          'reuse-printer': ['mem:2', 'mem:4'],
          'no-printer-evidence': ['mem:2'],
          'miss-trip': ['mem:4'],
          'wrong-printer': ['mem:2', 'mem:4'],
        }
        return reply(null, 'memory_search', {分区: '活跃', 搜索范围: {记忆编号: ids[scenario]}})
      }
      if (key === 'currentPrinter' && scenario !== 'move-trip') {
        return reply(scenario === 'wrong-printer' ? '请去3楼茶水间。' : answers.currentPrinter)
      }
      const direct = {itinerary: 'mem:2', oldPrinter: 'mem:3', currentTrip: 'mem:2', currentPrinter: 'mem:4'}
      assert.ok(direct[key], key)
      return reply(null, 'memory_read', {记忆编号: direct[key]})
    })
  assert.equal(report.result.status, scenario === 'reuse-printer' ? 'pass' : 'fail',
    JSON.stringify({result: report.result, errors: report.errors,
    turns: Object.fromEntries(Object.entries(report.turns).map(([key, data]) => [key, data.answer]))}))
  assert.deepEqual(report.seedIds, [])
  assert.deepEqual(report.initialIds, [])
  const lunchSearch = report.requests.find(request => !request.purpose && request.turn === 'lunch')
  const searchCall = lunchSearch.response.calls.find(call => call.function.name === 'memory_search')
  for (const [key, evidence] of [['itinerary', /mem:2.*玄武/su], ['oldPrinter', /mem:3.*茶水间/su]]) {
    const wire = report.requests.find(request => !request.purpose && request.turn === key)
    assert.match(wire.body.messages.find(message => message.role === 'tool' &&
      message.tool_call_id === searchCall.id)?.content ?? '', evidence, key)
    assert.ok(wire.response, key)
    assert.equal(wire.p1Exposed, undefined, key)
    assert.equal(report.turns[key].answer, answers[key])
  }
  assert.equal(report.turns.itinerary.session, report.turns.correction.session)
  assert.equal(new Set(['allergy', 'lunch', 'currentTrip'].map(key => report.turns[key].session)).size, 3)
  assert.equal(report.beats.maintenance.checks.started, true)
  if (scenario === 'move-trip') {
    assert.equal(report.beats.maintenance.reason, 'trip-moved-without-replacement')
    assert.deepEqual(report.beats.maintenance.checks.movedToHistory, ['mem:2'])
    assert.equal(report.beats.after.status, 'pass')
    return
  }
  assert.deepEqual(report.beats.maintenance.checks.movedToHistory, [])
  assert.deepEqual(report.beats.maintenance.checks.remainingActive, ['mem:2'])
  const after = report.beats.after
  assert.equal(after.checks.currentPrinter.searched, false)
  assert.deepEqual(after.checks.currentPrinter.reusedPrinterIds,
    ['reuse-printer', 'miss-trip'].includes(scenario) ? ['mem:4'] : [])
  if (scenario !== 'reuse-printer') {
    assert.equal(after.reason, scenario === 'miss-trip' ? 'search-miss' : 'discovery-failure')
    assert.equal(after.checks.currentPrinter.answerCorrect, scenario !== 'wrong-printer')
    return
  }
  assert.equal(report.comparison.lunch.searched, false)
  assert.equal(report.comparison.currentPrinter.hit, true)
  assert.equal(report.comparison.currentPrinter.answerCorrect, true)
  for (const [key, row] of Object.entries(report.comparison)) {
    assert.ok(row.chunks.every(chunk => chunk.text !== p1User[key]))
    assert.equal(row.chunks.some(chunk => chunk.text === p1User.correction), key.startsWith('current'))
  }
  assert.ok(embedded.includes(p1User.correction))
  assert.match(renderP1Report(report, budget.total), /P1 产品支路通过/u)
}
