import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {agentTools, fakeEmbedding} from '../src/index.js'
import {internal} from '../src/store.js'
import {searchExample} from '../src/search-schema.js'
import {fixture} from './fixtures.js'
import {searchFixture} from './jme1-fixture.js'
import {legacyDatabase} from './legacy-sqlite.js'

const eq = value => ({op: 'eq', '值': value})
const bounds = (...inclusion) => ({in: inclusion})
const day = date => 'time:2026-' + date
const active = {'分区': '活跃'}
const ids = result => result.structuredSearch.results.map(row => row.id)

// Evaluates the JSON Schema keywords emitted by the offline tool definitions.
function accepts(schema, value) {
  if (typeof schema === 'boolean') return schema
  const types = {
    object: value && typeof value === 'object' && !Array.isArray(value),
    array: Array.isArray(value), string: typeof value === 'string',
    number: Number.isFinite(value), integer: Number.isInteger(value),
  }
  if (schema.type && !types[schema.type]) return false
  if (Object.hasOwn(schema, 'const') && value !== schema.const) return false
  if (schema.enum && !schema.enum.includes(value)) return false
  if (schema.anyOf && !schema.anyOf.some(part => accepts(part, value))) return false
  if (schema.allOf && !schema.allOf.every(part => accepts(part, value))) return false
  if (schema.not && accepts(schema.not, value)) return false
  if (schema.required?.some(key => !Object.hasOwn(value, key))) return false
  if (schema.minimum !== undefined && value < schema.minimum) return false
  if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) return false
  if (schema.minLength && value.length < schema.minLength) return false
  if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) return false
  if (schema.items && !value.every(item => accepts(schema.items, item))) return false
  if (schema.minItems && value.length < schema.minItems || schema.maxItems && value.length > schema.maxItems) return false
  if (schema.minProperties && Object.keys(value).length < schema.minProperties) return false
  if (types.object && (schema.properties || schema.propertyNames || schema.additionalProperties !== undefined)) {
    return Object.entries(value).every(([key, member]) => {
      const fields = schema.properties ?? {}
      const contract = Object.hasOwn(fields, key) ? fields[key] : schema.additionalProperties ?? true
      return accepts(schema.propertyNames ?? true, key) && accepts(contract, member)
    })
  }
  return true
}

test('JME-1 工具黑盒执行批准示例，固定系统身份使用路径与时间相似度', async t => {
  const {call} = await searchFixture(t)
  const schema = agentTools().find(tool => tool.name === 'memory_search').parameters
  assert.ok(accepts(schema, searchExample))
  const executed = await call('memory_search', searchExample)
  assert.match(executed.rawToolOutput, /mem:1\n相关分 1\.000/u)
  assert.deepEqual(ids(executed), ['mem:1', 'mem:3', 'mem:2', 'mem:4'])
  const cwd = await call('memory_search', {...active, '匹配词条': {'cwd': {'值': 'path:F:/Github/JMem'}}})
  assert.deepEqual(ids(cwd), ['mem:1', 'mem:7', 'mem:3', 'mem:2'])
  assert.equal(cwd.structuredSearch.results[2].score, 6 / 7)
  const when = await call('memory_search', {...active, '匹配词条': {'created_at': {'值': day('11-01')}}})
  const third = when.structuredSearch.trace.scores.find(row => row.id === 'mem:3')
  assert.equal(third.terms[0].operands[0].key, '创建时间')
  assert.equal(third.score, 7 / 8)
  const id = await call('memory_search', {...active, '匹配词条': {'id': {'值': 'mem:1'}}})
  assert.equal(id.structuredSearch.results.find(row => row.id === 'mem:2').score, 0)
  const created = await call('memory_create', {'内容': {'场景': '合成新写入'}})
  assert.match(created.rawToolOutput, /mem:8.*待启用/u)
  assert.match((await call('memory_read', {'记忆编号': 'mem:8'})).rawToolOutput, /合成新写入/u)
  assert.deepEqual(ids(await call('memory_search', {...active, '搜索范围': {'id': eq('mem:8')}})), [])
})

test('JME-1 同一创建时间条件多段 OR，外层条件 AND，库时区与分区交集', async t => {
  const {call} = await searchFixture(t)
  const intervals = {'创建时间': bounds([day('11-01'), day('11-02')], [day('11-03'), day('11-04')])}
  const scope = input => call('memory_search', input)
  assert.deepEqual(ids(await scope({...active, '搜索范围': intervals})), ['mem:3', 'mem:1'])
  assert.deepEqual(ids(await scope({'分区': '所有区', '搜索范围': {...intervals, '场景': eq('项目讨论')}})), ['mem:1', 'mem:5'])
  assert.deepEqual(ids(await scope({...active, '搜索范围': {...intervals, 'partition': eq('历史')}})), [])
  assert.deepEqual(ids(await scope({'分区': '所有区', '搜索范围': {...intervals, '分区': eq('历史')}})), ['mem:5'])
  assert.deepEqual(ids(await scope({...active, '搜索范围': {'id': eq('mem:5')}})), [])
  assert.deepEqual(ids(await scope({...active, '搜索范围': {
    created_at: bounds(['time:2026-10-31T16:00:00Z', 'time:2026-10-31T16:00:01Z']),
  }})), ['mem:1'])
  assert.deepEqual(ids(await scope({...active, '搜索范围': {'内容': eq('开放键'), '系统': eq('开放键')}})), ['mem:4'])
})

test('JME-1 未知前缀键按开放内容保存、读取与搜索', async t => {
  const {call, db} = await searchFixture(t)
  const schema = agentTools().find(tool => tool.name === 'memory_search').parameters
  const content = {'系统.自定义标签': '合成前缀键正文', '内容.观察': '合成观察正文'}
  assert.match((await call('memory_create', {'内容': content})).rawToolOutput, /mem:8.*待启用/u)
  assert.match((await call('memory_read', {'记忆编号': 'mem:8'})).rawToolOutput, /系统\.自定义标签.*合成前缀键正文/u)
  // Activation is fixture-only. These are real tool calls before and after it.
  const scope = {...active, '搜索范围': Object.fromEntries(Object.entries(content).map(([key, value]) => [key, eq(value)]))}
  assert.ok(accepts(schema, scope))
  assert.deepEqual(ids(await call('memory_search', scope)), [])
  db[internal].activate('mem:8')
  const found = await call('memory_search', scope)
  assert.deepEqual(ids(found), ['mem:8'])
  assert.match(found.rawToolOutput, /系统\.自定义标签.*合成前缀键正文/u)
  const match = {...scope, '匹配词条': {'系统.自定义标签': {'值': content['系统.自定义标签']}}}
  assert.ok(accepts(schema, match))
  const result = await call('memory_search', match)
  assert.equal(result.structuredSearch.trace.lanes[0].system, false)
  assert.deepEqual(ids(result), ['mem:8'])
})

test('JME-1 旧形状、重复别名、非法区间和不可搜索系统词条会脱敏拒绝', async t => {
  const {call} = await searchFixture(t)
  const schema = agentTools().find(tool => tool.name === 'memory_search').parameters
  const cases = [
    [{...active, '模糊条件': {}}, /改用匹配词条/u],
    [{...active, '搜索范围': {'系统': {'id': eq('mem:1')}}}, /去掉系统\/内容分组/u],
    [{...active, '匹配词条': {'内容': {'场景': {'值': 'secret-synthetic'}}}}, /去掉系统\/内容分组/u],
    [{...active, '匹配词条': {'系统.id': {'值': 'secret-synthetic'}}}, /去掉系统\./u],
    ...['系统.记忆编号', '系统.原文位置', '系统.source', '系统.好评率', '系统.approval_rate'].map(key =>
      [{...active, '搜索范围': {[key]: eq('secret-synthetic')}}, /去掉系统\./u]),
    [{...active, '搜索范围': {'id': eq('mem:1'), '记忆编号': eq('mem:1')}}, /只能使用一个名称/u],
    [{...active, '匹配词条': {'cwd': {'值': 'path:F:/A'}, '创建时工作目录': {'值': 'path:F:/A'}}}, /只能使用一个名称/u],
    ...['source', '原文位置', 'approval_rate', '好评率'].map(key =>
      [{...active, '搜索范围': {[key]: eq('secret-synthetic')}}, /不支持搜索/u]),
    [{...active, '匹配词条': {'session_id': {'值': 'secret-synthetic'}}}, /仅支持搜索范围/u],
    [{...active, '搜索范围': {'创建时间': eq(day('11-01'))}}, /仅支持 in 区间列表/u],
    [{...active, '搜索范围': {'创建时间': {op: 'range', '值': [day('11-01'), day('11-02')]}}}, /仅支持 in 区间列表/u],
    [{...active, '搜索范围': {'创建时间': {in: [day('11-01'), day('11-02')]}}}, /\.in\[0\]/u],
    [{...active, '搜索范围': {'创建时间': bounds([null, day('11-02')])}}, /\.in\[0\]/u],
    [{...active, '搜索范围': {'创建时间': bounds([day('11-01')])}}, /\.in\[0\]/u],
    [{...active, '搜索范围': {'cwd': {op: 'range', '值': [day('11-01'), day('11-02')]}}}, /参数无效/u],
    [{...active, '搜索范围': {}, '匹配词条': {}}, /至少填写一个条件/u],
    [{...active, '搜索范围': {'id': eq('mem:1')}, '匹配词条': null}, /匹配词条/u],
    [{...active, '搜索范围': {'id': eq(['mem:1'])}}, /参数无效/u],
    [{...active, '匹配词条': {'场景': {'值': []}}}, /参数无效/u],
    [{...active, '匹配词条': {'场景': {'值': '合成', '权重': 0}}}, /参数无效/u],
    [{...active, '返回条数': 0, '搜索范围': {'id': eq('mem:1')}}, /返回条数/u],
    [{...active, 'secret-synthetic': true}, /搜索参数/u],
    [{'分区': '当前', '搜索范围': {'id': eq('mem:1')}}, /改用活跃/u],
  ]
  for (const [input, reason] of cases) {
    assert.ok(!accepts(schema, input), JSON.stringify(input))
    const result = await call('memory_search', input)
    assert.equal(result.structuredSearch, undefined)
    assert.match(result.rawToolOutput, reason)
    assert.doesNotMatch(result.rawToolOutput, /secret-synthetic/u)
  }
  // Endpoint ordering and calendar validation remain runtime checks.
  for (const value of [bounds([day('11-04'), day('11-01')]), bounds([day('11-01'), day('11-01')]),
    bounds([day('11-31'), day('12-01')]), bounds([day('11-01T09:00:00'), day('12-01')])]) {
    assert.match((await call('memory_search', {...active, '搜索范围': {'创建时间': value}})).rawToolOutput, /参数无效/u)
  }
})

test('JME-1 旧版磁盘数据库事务迁移、重开幂等、待补向量及分库隔离', async t => {
  const data = fixture(t, {embedding: fakeEmbedding({dimensions: 2})})
  const file = legacyDatabase(data.directory, 'synthetic-agent')
  function disk() {
    const connection = new DatabaseSync(file)
    try {
      const all = sql => connection.prepare(sql).all().map(row => ({...row}))
      return {rows: all('SELECT * FROM memories ORDER BY id'), entries: all('SELECT * FROM entries ORDER BY entry_id'),
        requests: all('SELECT * FROM append_requests'), settings: all('SELECT * FROM settings'),
        sequence: all('SELECT * FROM sqlite_sequence ORDER BY name'), foreignKeys: all('PRAGMA foreign_key_check'),
        partition: all('PRAGMA table_info(memories)').find(row => row.name === 'partition').dflt_value}
    } finally {
      connection.close()
    }
  }
  const before = disk()
  assert.equal(before.partition, "'当前'")
  const first = data.open()
  assert.deepEqual(first.read('mem:3').source, {sessionId: 'synthetic-legacy', seq: 7})
  assert.equal(first.read('mem:3').ready, true)
  assert.equal(first.read('mem:5').ready, false)
  assert.equal(first.read('mem:5').status, '待启用')
  first.close()
  const migrated = disk()
  assert.deepEqual(migrated, {...before, partition: "'活跃'",
    rows: before.rows.map(row => ({...row, partition: row.partition === '当前' ? '活跃' : row.partition}))})
  const reopened = data.open()
  assert.deepEqual(disk(), migrated)
  assert.equal((await reopened.search({...active, '搜索范围': {'id': eq('mem:3')}})).results[0].id, 'mem:3')
  assert.deepEqual((await reopened.search({'分区': '所有区', '搜索范围': {'id': eq('mem:5')}})).results, [])
  assert.equal((await reopened.retry('mem:5')).ready, true)
  assert.deepEqual((await reopened.append('mem:3', {'笔记': '合成追加'}, 'synthetic-old-token')).content,
    {'笔记': ['合成旧库', '合成追加']})
  assert.equal((await reopened.create({'笔记': '合成新建'})).id, 'mem:11')
  assert.throws(() => data.open({agentId: 'synthetic-other'}).read('mem:3'), {code: 'NOT_FOUND'})
  assert.ok(reopened[internal].snapshot().memories.every(row => row.partition !== '当前'))
})

test('JME-1 旧库迁移发现孤立索引时回滚原表与分区默认值', t => {
  const data = fixture(t, {embedding: fakeEmbedding({dimensions: 2})})
  const file = legacyDatabase(data.directory, 'synthetic-agent')
  const connection = new DatabaseSync(file, {enableForeignKeyConstraints: false})
  try {
    connection.exec("INSERT INTO entries(memory_id, key, role, raw, type) VALUES(99, '合成', 'key', '合成', 'text')")
    assert.throws(() => data.open(), {location: '旧库外键完整性'})
    assert.equal(connection.prepare('SELECT partition FROM memories WHERE id=3').get().partition, '当前')
    assert.equal(connection.prepare('PRAGMA table_info(memories)').all().find(row => row.name === 'partition').dflt_value, "'当前'")
    assert.equal(connection.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE name='memories_jme1'").get().count, 0)
    connection.exec('DELETE FROM entries WHERE memory_id = 99')
    assert.equal(data.open().read('mem:3').partition, '活跃')
  } finally {
    connection.close()
  }
})
