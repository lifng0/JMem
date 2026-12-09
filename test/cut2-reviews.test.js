import test from 'node:test'
import assert from 'node:assert/strict'
import {fixture} from './fixtures.js'
import {agentTools, residentSnapshot, templates} from '../src/agent.js'
import {applyTestFixture} from '../src/dsh-plugin.js'
import {fakeEmbedding} from '../src/embedding.js'
import {internal} from '../src/store.js'

const search = (...ids) => ({分区: '所有区', 搜索范围: {记忆编号: ids}})
const bad = (id, reason) => ({记忆编号: id, 原因: reason})

async function seed(db) {
  const ids = []
  for (const [text, partition] of [['蓝色卡片', '历史'], ['红色卡片', '活跃'], ['常驻约定', '活跃']]) {
    const {id} = await db.create({约定: text}, {source: {sessionId: 'synthetic-origin', seq: 7}})
    db[internal].activate(id, partition)
    ids.push(id)
  }
  return ids
}

test('R2-2 至 R2-5：校验、批量好评、原事件改评、持久化及跨检索隔离', async t => {
  const f = fixture(t)
  const db = f.open()
  const [a, b, other] = await seed(db)
  const tools = Object.fromEntries(agentTools(db, {sessionId: 'synthetic-reviewer'}).map(tool => [tool.name, tool.run]))
  assert.match(await tools.memory_bad_review(bad(a, '失实')), /最近一次检索/u)
  await tools.memory_search(search(a, b))
  assert.match(await tools.memory_bad_review(bad(other, '越界')), /最近一次检索/u)
  assert.match(await tools.memory_bad_review(bad(a, ' \n ')), /参数无效.*原因/u)
  assert.match(await tools.memory_bad_review({...bad(a, '失实'), sessionId: 'agent claim'}), /参数无效/u)
  assert.match(await tools.memory_mark_remaining_good({记忆编号: a}), /参数无效/u)
  for (const id of [a, b, other]) assert.deepEqual(db.reviews.stats(id), {good: 0, bad: 0})

  const firstTime = Date.parse('2026-12-06T06:00:00Z')
  let now = firstTime
  t.mock.method(Date, 'now', () => now)
  assert.match(await tools.memory_mark_remaining_good({}), /已标未见问题：mem:[12]、mem:[12]/u)
  const [original] = db.reviews.recent(a)
  assert.equal(original.rated_at, firstTime)
  assert.equal(original.session_id, 'synthetic-reviewer')
  assert.equal(original.reason, null)
  now += 1000
  assert.match(await tools.memory_bad_review(bad(a, '记录错误')), /未见问题改为差评/u)
  assert.match(await tools.memory_mark_remaining_good({}), /没有新标记/u)
  const reopened = f.open()
  assert.deepEqual(reopened.reviews.recent(a), [{...original, verdict: 'bad', reason: '记录错误', rated_at: now}])
  assert.deepEqual(reopened.reviews.stats(b), {good: 1, bad: 0})
  assert.deepEqual(reopened.reviews.stats(other), {good: 0, bad: 0})
  assert.equal(reopened.read(a).partition, '历史')

  await tools.memory_search(search(a))
  assert.match(await tools.memory_bad_review(bad(b, '上一批')), /最近一次检索/u)
  await tools.memory_mark_remaining_good({})
  const events = reopened.reviews.recent(a)
  assert.equal(events.length, 2)
  assert.notEqual(events[0].retrieval_id, events[1].retrieval_id)
  assert.deepEqual(reopened.reviews.stats(a), {good: 1, bad: 1})
})

test('R2-6 至 R2-8、R2-10：搜索布局和本批未标行、反馈统计及详情最近五条', async t => {
  const db = fixture(t).open()
  let now = Date.parse('2026-12-06T06:00:00Z')
  t.mock.method(Date, 'now', () => now)
  const [a, b] = await seed(db)
  const maintainedAt = now
  let visible = []
  const tools = Object.fromEntries(agentTools(db, {sessionId: 'synthetic-reviewer',
    visibleIds: () => visible}).map(tool => [tool.name, tool.run]))
  const initial = await tools.memory_search(search(a, b))
  assert.equal(initial.split(templates.heading).length - 1, 1)
  assert.match(initial, /约定：蓝色卡片\n系统 · [^\n]+\n反馈 · 尚无评价\n溯源 · /u)
  assert.doesNotMatch(initial, /管理 ·|好评率/u)
  assert.match(initial, /记忆状态 · 本批未标：mem:[12]、mem:[12] · 限最近一次检索 · 可不标$/u)
  assert.doesNotMatch(await tools.memory_search(search('mem:999')), /本批未标/u)
  assert.match(await tools.memory_mark_remaining_good(), /没有新标记/u)
  for (let n = 1; n <= 6; n++) {
    now += 1000
    await tools.memory_search(search(a))
    if (n === 2) await tools.memory_mark_remaining_good()
    else await tools.memory_bad_review(bad(a, '合成原因 ' + n))
  }
  const result = await tools.memory_search(search(a))
  const expected = [6, 5, 4].map(n =>
    `评价 · 差评 · ${new Date(maintainedAt + n * 1000).toISOString()} · 合成原因 ${n}`)
  assert.ok(result.includes(['反馈 · 好评 1 · 差评 5 · 好评率 17% · 不代表正确率',
    ...expected, '溯源 ·'].join('\n')))
  assert.deepEqual(result.split('\n').filter(line => line.startsWith('评价 ·')), expected)
  assert.doesNotMatch(result, /synthetic-reviewer|管理 ·/u)
  assert.equal(db.read(a).last_maintained_at, maintainedAt)
  const {text: resident} = residentSnapshot(db, [a], {estimateMessage: () => 0})
  assert.match(resident, /最近维护 .*\n反馈 · 好评 1 · 差评 5/u)
  assert.doesNotMatch(resident, /评价 ·|合成原因/u)

  await db.append(a, {注记: '完成维护'})
  const maintained = await tools.memory_search(search(a))
  assert.match(maintained, /反馈 · 好评 1 · 差评 5[^\n]+\n溯源/u)
  assert.doesNotMatch(maintained, /评价 ·|合成原因/u)
  assert.match(await tools.memory_read({记忆编号: a}), /评价 · 好评 ·/u)
  now += 1000
  await tools.memory_bad_review(bad(a, '新差评'))
  const after = await tools.memory_search(search(a))
  assert.match(after, /评价 · 差评 · [^\n]+ · 新差评\n溯源/u)
  assert.doesNotMatch(after, /合成原因/u)
  visible = [a]
  const ref = await tools.memory_search(search(a))
  assert.match(ref, /^mem:1\n\n记忆状态/u)
  assert.doesNotMatch(ref, /系统 ·|反馈 ·|评价 ·|记忆数据/u)
  const detail = await tools.memory_read({记忆编号: a})
  assert.match(detail, /约定：蓝色卡片/u)
  const lines = detail.split('\n').filter(line => line.startsWith('评价 ·'))
  assert.equal(lines.length, 5)
  assert.deepEqual(lines.map(line => line.match(/合成原因 (\d)/u)?.[1] ?? '新差评'),
    ['新差评', '6', '5', '4', '3'])
  assert.match(detail, /反馈 · 好评 1 · 差评 6[^\n]+\n评价 · 差评/u)
  assert.match(detail, /\n溯源 · [^\n]+\n管理 · 已启用 · 历史 · 普通$/u)
  assert.doesNotMatch(detail, /synthetic-reviewer|合成原因 1/u)
})

test('R2-1、R2-5、R2-9：DSH 注册、宿主位置、常驻排除、已评和压缩后隐藏名单', async t => {
  const {directory} = fixture(t)
  const hooks = new Map()
  const contexts = new Map()
  const tools = new Map()
  const events = []
  const session = {id: 'synthetic-dsh', header: {}, surface: {nodes: []}, snapshotEvents: () => events}
  const agent = {session, ctx: {on() {}, tools: {register: tool => tools.set(tool.name, tool)},
    systemPrompt: {section() {}, context: entry => contexts.set(entry.name, entry)}}}
  t.after(() => hooks.get('agent/disposed')?.({agent}))
  let state
  applyTestFixture({on: (name, fn) => hooks.set(name, fn), tokenMeter: {estimateMessage: () => 1}},
    {directory, namespace: () => 'synthetic', onReady: value => { state = value }}, fakeEmbedding())
  await hooks.get('agent/created')({agent})
  const [a, b, resident] = await seed(state.db)
  state.setResidents([resident])
  assert.match(contexts.get('jmem-residents').text(), new RegExp(resident, 'u'))
  const status = contexts.get('jmem-status')
  const onlyTime = /^当前时间：[^\n]+ 北京时间$/u
  assert.match(status.text(), onlyTime)
  assert.ok(status.order < contexts.get('jmem-residents').order)
  const negative = tools.get('memory_bad_review')
  const positive = tools.get('memory_mark_remaining_good')
  assert.deepEqual(negative.parameters.required, ['记忆编号', '原因'])
  assert.deepEqual(positive.parameters.properties, {})
  for (const phrase of ['本身有缺陷', '用错场景', '检索不太准', '适用范围', '过时', '应写差评', '同一轮差评旧条、新建现行记忆并关联两条', 'dreaming 不调用']) {
    assert.ok(negative.description.includes(phrase), phrase)
  }
  assert.match(positive.description, /不表示已证明有用，也不表示内容为真/u)
  async function call(name, input) {
    const tool = tools.get(name)
    const seq = events.length
    const callId = 'call-' + seq
    events.push({seq, type: 'tool/call', data: {name, callId}})
    const output = await tool.execute(input, {agent, callId, signal: new AbortController().signal})
    const result = {seq: seq + 1, type: 'tool/result', sourceEventSeqs: [seq], data: {
      message: {content: tool.output.render(input, output)},
      meta: tool.output.presentationMeta(input, output),
    }}
    events.push(result)
    session.surface.nodes.push(result.seq)
    return result
  }
  const older = await call('memory_search', search(a))
  const latest = await call('memory_search', search(a, b))
  assert.match(latest.data.message.content[0].text, /(?:^|\n)mem:1(?:\n|$)/u)
  assert.doesNotMatch(latest.data.message.content[0].text, /蓝色卡片/u)
  const detail = await call('memory_read', {记忆编号: a})
  assert.match(detail.data.message.content[0].text, /约定：蓝色卡片/u)
  assert.doesNotMatch(detail.data.message.content[0].text, /本批未标/u)
  assert.match(status.text(), /北京时间\n记忆状态 · 本批未标：mem:[12]、mem:[12] · 限最近一次检索 · 可不标$/u)
  await assert.rejects(call('memory_bad_review', bad(resident, '常驻项')), /最近一次检索/u)

  session.surface.nodes = [older.seq]
  assert.match(status.text(), onlyTime, '同编号旧结果仍在时也隐藏新一批的名单')
  session.surface.nodes.push(latest.seq)
  const content = latest.data.message.content
  latest.data.message.content = [{type: 'text', text: templates.heading}]
  assert.match(status.text(), onlyTime, '摘要替换正文后，单凭元数据不显示名单')
  latest.data.message.content = content

  await call('memory_bad_review', bad(a, '合成缺陷'))
  assert.match(status.text(), /本批未标：mem:2 · 限最近一次检索/u)
  assert.equal(state.db.reviews.recent(a)[0].session_id, session.id)
  await call('memory_mark_remaining_good', {})
  assert.match(status.text(), onlyTime)
  assert.deepEqual(state.db.reviews.stats(b), {good: 1, bad: 0})
  assert.deepEqual(state.db.reviews.stats(resident), {good: 0, bad: 0})
  await call('memory_search', search(b))
  assert.match(status.text(), /本批未标：mem:2 · 限最近一次检索/u)
  const empty = await call('memory_search', search('mem:999'))
  assert.doesNotMatch(empty.data.message.content[0].text, /本批未标/u)
  assert.match(status.text(), onlyTime)
})

test('D49：最近维护时间随实际修改和已处理刷新', async t => {
  const db = fixture(t).open()
  let now = Date.parse('2026-12-08T00:00:00Z')
  t.mock.method(Date, 'now', () => now)
  await assert.rejects(db.create({最近维护时间: '自行填写'}), /参数无效/u)
  const {id, created_at, last_maintained_at} = await db.create({约定: '原词条'})
  assert.equal(last_maintained_at, created_at)
  assert.equal(last_maintained_at, now)
  db[internal].activate(id)
  const round = 'd49'
  assert.ok(db.dreaming.begin(round, {now, recentMs: 1000, batchSize: 1, minBad: 1, maxMs: 60000}).length)
  const signal = new AbortController().signal
  const measure = () => 0
  now++
  await db.dreaming.maintain(round, {id, action: '修改', key: '约定', original: '原词条', value: '新词条'},
    signal, measure, 100)
  assert.equal(db.read(id).last_maintained_at, now)
  now++
  db.dreaming.move(round, [id], '历史')
  assert.equal(db.read(id).last_maintained_at, now)
  now++
  db.dreaming.updateResidents(round, [id], [], measure, 100)
  assert.equal(db.read(id).last_maintained_at, now)
  const maintained = now
  for (const result of ['待继续', '暂无法判断']) {
    now++
    db.dreaming.mark(round, [{id, result, version: 0}])
    assert.equal(db.read(id).last_maintained_at, maintained)
  }
  db.dreaming.move(round, [id], '历史')
  db.dreaming.updateResidents(round, [id], [], measure, 100)
  db.maintenance.setResidents([id])
  await db.dreaming.maintain(round, {id, action: '修改', key: '约定', original: '新词条', value: '新词条'},
    signal, measure, 100)
  assert.equal(db.read(id).last_maintained_at, maintained)
  now++
  db.dreaming.mark(round, [{id, result: '已处理', version: 0}])
  const [row] = db[internal].snapshot().memories
  assert.equal(row.last_maintained_at, now)
  assert.equal(row.created_at, created_at)
  assert.deepEqual(row.content, {约定: '新词条'})
  now++
  const createdInDreaming = await db.dreaming.create({约定: '维护中新建'}, round, signal)
  assert.equal(createdInDreaming.last_maintained_at, createdInDreaming.created_at)
})
