import test from 'node:test'
import assert from 'node:assert/strict'
import {agentTools} from '../src/index.js'
import {internal} from '../src/store.js'
import {fixture, scenario, handEmbedding} from './fixtures.js'

test('手算向量与标注合成库：范围、异名召回、精排、多值、缺失权重与低相关', async t => {
  const {db, input} = await scenario(t)
  const {results, trace} = await db.search(input, {trace: true})
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-12, String(actual))
  assert.deepEqual(trace.eligible, ['mem:1', 'mem:2', 'mem:3', 'mem:4'])
  assert.equal(trace.lanes.length, 3)
  assert.deepEqual(trace.lanes[0].selected.map(row => row.id), ['mem:1', 'mem:2'])
  assert.deepEqual(trace.union, ['mem:1', 'mem:2'])
  near(trace.scores[0].terms[0].score, 0.875)
  near(results[0].score, 0.875 / 4)
  near(results[1].score, 0.875 * 0.7 / 4)
  assert.equal(trace.fullRanking.find(row => row.id === 'mem:4').score, 0)
  assert.equal(results[0].low, true)
  assert.deepEqual(results.map(row => row.id), ['mem:1', 'mem:2'])
  assert.equal(results[0].content['适用条件'], '仅蓝色回合')
  assert.equal(results[0].content['引用'], 'mem:77')
  assert.equal('trace' in await db.search(input), false)
  assert.deepEqual((await db.search(input, {visible: ['mem:1']})).results[0], {id: 'mem:1'})
})

test('黑盒工具：创建宽松、待启用可读取，拒绝越权与调试输出', async t => {
  const db = fixture(t).open()
  const tools = Object.fromEntries(agentTools(db).map(tool => [tool.name, tool.run]))
  assert.deepEqual(Object.keys(tools), ['memory_create', 'memory_search', 'memory_read', 'memory_help'])
  assert.match(await tools.memory_create({'内容': {'合成观察': '可能是红色', '环境': '虚构沙盘'}}), /mem:1.*待启用/u)
  assert.match(await tools.memory_create({'内容': {'合成观察': '可能是蓝色'}}), /mem:2/u)
  assert.match(await tools.memory_read({'记忆编号': 'mem:1'}), /可能是红色/u)
  const input = {'分区': '所有区', '搜索范围': {'记忆编号': {op: 'eq', '值': 'mem:1'}}}
  assert.match(await tools.memory_search(input), /没有符合/u)
  db[internal].activate('mem:1', '历史')
  assert.match(await tools.memory_search(input), /可能是红色/u)
  assert.match(await tools.memory_search({...input, '分区': '活跃'}), /没有符合/u)
  assert.match(await tools.memory_search({...input, trace: true}), /参数无效/u)
  assert.match(await tools.memory_create({'内容': {'启用状态': '已启用'}}), /参数无效/u)
})

test('每路 50 条上限、按记忆去重、非零阈值保底且不跨范围', async t => {
  const db = fixture(t, {embedding: handEmbedding, config: {minimum: 2, thresholds: {text: 0.95}}}).open()
  for (let i = 0; i < 53; i++) {
    const row = await db.create({'约定': ['卡片', '卡片'], '批次': i < 3 ? '小组' : '大组'})
    db[internal].activate(row.id)
  }
  const input = {'分区': '活跃', '匹配词条': {'约定': {'值': '卡片'}}}
  assert.equal((await db.search(input, {trace: true})).trace.union.length, 50)
  input['匹配词条']['约定']['值'] = '暗号甲'
  assert.equal((await db.search(input, {trace: true})).trace.union.length, 2)
  input['搜索范围'] = {'记忆编号': {op: 'eq', '值': 'mem:53'}}
  assert.deepEqual((await db.search(input, {trace: true})).trace.union, ['mem:53'])
})
