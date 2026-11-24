import test from 'node:test'
import assert from 'node:assert/strict'
import {Worker} from 'node:worker_threads'
import {readdirSync} from 'node:fs'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {fixture, handEmbedding} from './fixtures.js'
import {internal} from '../src/store.js'
import {fakeEmbedding, dashScope} from '../src/index.js'

test('跨连接并发编号、跨 agent 隔离、重启保存向量与来源', async t => {
  const {open, directory} = fixture(t)
  const moduleURL = new URL('../src/index.js', import.meta.url).href
  const groups = await Promise.all(Array.from({length: 3}, () => new Promise((resolve, reject) => {
    const worker = new Worker(`
      import {parentPort, workerData} from 'node:worker_threads';
      import {openMemory, fakeEmbedding} from ${JSON.stringify(moduleURL)};
      const db = openMemory({directory: workerData, agentId: 'synthetic-agent', embedding: fakeEmbedding()});
      const results = await Promise.all(Array.from({length: 4}, () => db.create({'词条':'合成'}, {source:{sessionId:'synthetic',seq:0}})));
      db.close();
      parentPort.postMessage(results.map(row => row.id));
    `, {eval: true, workerData: directory})
    worker.once('error', reject)
    worker.once('message', resolve)
    worker.once('exit', code => { if (code) reject(new Error('worker exit ' + code)) })
  })))
  const ids = groups.flat()
  assert.equal(new Set(ids).size, 12)
  const db = open()
  const before = db[internal].snapshot()
  assert.equal(before.entries.length, 24)
  assert.ok(before.entries.every(row => row.vector))
  db.close()
  const reopened = open()
  assert.deepEqual(reopened[internal].snapshot(), before)
  assert.equal(reopened.read(ids[0]).source.seq, 0)
  assert.equal((await reopened.create({'观察': '新合成'})).id, 'mem:13')
  assert.throws(() => open({agentId: 'synthetic-other'}).read(ids[0]), {code: 'NOT_FOUND'})
})

test('SQLite 写入中段失败时回滚内容、索引与追加令牌', async t => {
  const {open, directory} = fixture(t)
  const db = open()
  const row = await db.create({'约定': '合成'})
  const raw = new DatabaseSync(join(directory, readdirSync(directory).find(file => file.endsWith('.sqlite'))))
  try {
    raw.exec(`CREATE TRIGGER synthetic_failure BEFORE INSERT ON entries WHEN NEW.raw = '合成失败'
      BEGIN SELECT RAISE(ABORT, 'synthetic'); END`)
    const before = db[internal].snapshot()
    await assert.rejects(db.create({'约定': '合成失败'}))
    await assert.rejects(db.append(row.id, {'约定': '合成失败'}, 'synthetic-token'))
    assert.deepEqual(db[internal].snapshot(), before)
    raw.exec('DROP TRIGGER synthetic_failure')
    await db.append(row.id, {'约定': '合成失败'}, 'synthetic-token')
    assert.deepEqual(db.read(row.id).content['约定'], ['合成', '合成失败'])
  } finally {
    raw.close()
  }
})

test('向量失败保留内容，重启待补算，并发字面追加及令牌重试', async t => {
  let failed = true
  const embedding = {...handEmbedding, async embedDocuments(texts) {
    if (failed) throw new Error('synthetic unavailable')
    return handEmbedding.embedDocuments(texts)
  }}
  const {open} = fixture(t, {embedding})
  const first = open()
  const row = await first.create({'约定': '卡片', '数字': 'mem:7'})
  first[internal].activate(row.id)
  first.close()
  const db = open()
  assert.equal(db.read(row.id).ready, false)
  assert.equal((await db.search({'分区': '活跃', '匹配词条': {'约定': {'值': '卡片'}}})).results.length, 0)
  assert.equal((await db.search({'分区': '活跃', '匹配词条': {'数字': {'值': 'mem:7'}}})).results[0].score, 1)
  await Promise.all([
    db.append(row.id, {'约定': '次选'}, 'retry-a'),
    open().append(row.id, {'约定': '干扰', '废弃': '合成标签'}),
    open().append(row.id, {'约定': '次选'}, 'retry-a'),
  ])
  assert.deepEqual(db.read(row.id).content['约定'], ['卡片', '次选', '干扰'])
  await assert.rejects(db.append(row.id, {'约定': '其他'}, 'retry-a'), {location: '追加重试标识'})
  failed = false
  assert.equal((await db.append(row.id, {'约定': '次选'}, 'retry-a')).ready, true)
  assert.equal(db.read(row.id).status, '已启用')
  assert.equal(db.read(row.id).partition, '活跃')
  assert.equal((await db.search({'分区': '活跃', '匹配词条': {'约定': {'值': '卡片'}}})).results[0].id, row.id)
})

test('模型和维度更换需要原子重算，拒绝迁移期间过期快照', async t => {
  const {open} = fixture(t, {embedding: handEmbedding})
  const db = open()
  const row = await db.create({'约定': '卡片'})
  db[internal].activate(row.id)
  const next = fakeEmbedding({model: 'synthetic-next', dimensions: 5})
  const replacement = open({embedding: next})
  const query = {'分区': '活跃', '匹配词条': {'约定': {'值': '卡片'}}}
  await assert.rejects(replacement.search(query), {code: 'MODEL'})
  const before = db[internal].snapshot()
  await assert.rejects(replacement.rebuildVectors({...next, async embedDocuments() { throw Error('synthetic') }}))
  assert.deepEqual(db[internal].snapshot(), before)
  const migrating = replacement.rebuildVectors({...next, async embedDocuments(texts) {
    await db.append(row.id, {'约定': '次选'})
    return next.embedDocuments(texts)
  }})
  await assert.rejects(migrating, {code: 'MODEL'})
  await replacement.rebuildVectors()
  assert.ok(replacement[internal].snapshot().entries.every(entry => JSON.parse(entry.vector).length === 5))
  assert.equal((await replacement.search(query)).results.length, 1)
  await assert.rejects(db.search(query), {code: 'MODEL'})
})

test('参数边界、系统角色、路径、混合时间与 DST', async t => {
  const db = fixture(t, {config: {zone: 'America/New_York'}}).open()
  const row = await db.create({'事件': ['time:2026-03-08', 'time:2026-03-09T00:00:00-04:00'],
    '路径': 'path:F:/Synthetic/', '日期字面': '2026-03-08'})
  db[internal].activate(row.id)
  const hard = (key, op, value) => db.search({'分区': '活跃',
    '搜索范围': {[key]: {op, '值': value}}})
  assert.equal((await hard('事件', 'eq', 'time:2026-03-08T00:00:00-05:00')).results.length, 0)
  assert.equal((await hard('事件', 'in', ['time:2026-03-09T04:00:00Z'])).results.length, 1)
  assert.equal((await hard('事件', 'range', ['time:2026-03-09T03:59:00Z', 'time:2026-03-09T04:00:00Z'])).results.length, 1)
  assert.equal((await hard('事件', 'range', ['time:2026-03-09T04:00:01Z', 'time:2026-03-09T05:00:00Z'])).results.length, 0)
  assert.equal((await hard('路径', 'eq', 'path:F:/Synthetic')).results.length, 1)
  assert.equal((await hard('路径', 'eq', 'path:f:/Synthetic')).results.length, 0)
  const fuzzy = await db.search({'分区': '活跃', '匹配词条': {'路径': {'值': 'path:F:/Synthetic/round'}}})
  assert.equal(fuzzy.results[0].score, 0.8)
  const time = await db.search({'分区': '活跃', '匹配词条': {'事件': {'值': 'time:2026-03-16T04:00:00Z'}}})
  assert.equal(time.results[0].score, 0.5)
  await assert.rejects(hard('创建时间', 'eq', 'time:2026-03-08'), /参数无效/u)
  for (const invalid of ['time:2026-02-30', 'time:2026-01-01T10:00:00', 'path:relative', 'mem:0', 'text:标签', 'date:2026-03-08']) {
    await assert.rejects(db.create({'事件': invalid}), {location: '内容[0].值[0]'})
  }
  await assert.rejects(hard('记忆编号', 'range', ['mem:1', 'mem:3'], '系统'))
  await assert.rejects(hard('事件', 'or', '合成'))
  for (const bad of [{}, {'分区': '活跃'}, {'分区': '活跃', '返回条数': 21},
    ...[0, -1, Infinity, '2'].map(weight => ({'分区': '活跃', '匹配词条': {'事件': {'值': '合成', '权重': weight}}}))]) {
    await assert.rejects(db.search(bad))
  }
  await assert.rejects(db.append(row.id, {partition: '合成'}))
})

test('注入 fetch：DashScope 分包、用途、顺序、失败脱敏与无密钥', async () => {
  const calls = []
  const fetch = async (url, request) => {
    const body = JSON.parse(request.body)
    calls.push({url, body, auth: request.headers.Authorization})
    return {ok: true, json: async () => ({output: {embeddings: body.input.texts.map((_, text_index) =>
      ({text_index, embedding: text_index ? [0, 2] : [3, 0]})).reverse()}})}
  }
  const texts = Array.from({length: 21}, (_, i) => '合成' + i)
  const client = dashScope({apiKey: 'synthetic-key', dimensions: 2, fetch})
  const docs = await client.embedDocuments(texts)
  await client.embedQueries(['合成查询'])
  assert.deepEqual(calls.map(call => call.body.input.texts.length), [20, 1, 1])
  assert.deepEqual(docs.slice(0, 2), [[1, 0], [0, 1]])
  assert.deepEqual(calls[0].body.parameters, {dimension: 2, output_type: 'dense', text_type: 'document'})
  assert.equal(calls[2].body.parameters.text_type, 'query')
  assert.equal(calls[0].url, 'https://dashscope.aliyuncs.com/api/v1/services/embeddings/text-embedding/text-embedding')
  assert.equal(calls[0].auth, 'Bearer synthetic-key')
  assert.equal(calls[0].body.model, 'qwen3.7-text-embedding')
  await assert.rejects(dashScope({fetch}).embedQueries(['合成']), {kind: 'missing-key'})
  assert.equal(calls.length, 3)
  await assert.rejects(dashScope({apiKey: 'synthetic-key', fetch: async () => ({ok: false, status: 401})})
    .embedQueries(['合成']), {kind: 'http', status: 401})
  await assert.rejects(dashScope({apiKey: 'synthetic-key', fetch: async () => {throw Error('synthetic secret')}})
    .embedQueries(['合成']), {message: 'transport'})
  await assert.rejects(dashScope({apiKey: 'synthetic-key', fetch: async () => ({ok: true, json: async () => ({})})})
    .embedQueries(['合成']), {message: 'invalid-response'})
})

test.skip('真实 DashScope 冒烟：本轮未授权联网或付费调用，固定跳过')

test('创建提交后遇整库重算，仍交回已持久化的编号', async t => {
  const prior = handEmbedding
  const next = fakeEmbedding({model: 'synthetic-replacement', dimensions: 5})
  let replacement
  const embedding = {...prior, async embedDocuments(texts) {
    await replacement.rebuildVectors()
    return prior.embedDocuments(texts)
  }}
  const {open} = fixture(t, {embedding})
  const db = open()
  replacement = open({embedding: next})
  const row = await db.create({'约定': '卡片'})
  assert.equal(row.id, 'mem:1')
  assert.equal(row.ready, true)
  assert.ok(replacement[internal].snapshot().entries.every(entry => JSON.parse(entry.vector).length === 5))
})
