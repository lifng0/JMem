import assert from 'node:assert/strict'
import {readFileSync, writeFileSync} from 'node:fs'
import {agentTools, dashScope, fakeEmbedding} from '../src/index.js'
import {internal} from '../src/store.js'
import {fixture} from '../test/fixtures.js'

const toolMap = db => Object.fromEntries(agentTools(db).map(tool => [tool.name, tool.run]))
const fuzzy = key => ({'分区': '活跃', '匹配词条': {[key]: {'值': '合成共同值'}}})
const hard = (key, op, value) => ({
  '分区': '活跃', '搜索范围': {[key]: {op, '值': value}},
})

async function cutoffProbe() {
  const vectors = {'合成共同值': [1, 0], '查询键': [1, 0], '异名键': [0, 1]}
  const data = fixture(null, {embedding: fakeEmbedding({dimensions: 2, vectors}),
    config: {minimum: 5, thresholds: {text: 0}, limit: 5}})
  try {
    const db = data.open()
    const memories = []
    for (let i = 1; i <= 51; i++) {
      const content = {[i === 51 ? '查询键' : '异名键']: '合成共同值'}
      const {id} = await db.create(content)
      db[internal].activate(id)
      memories.push({id, partition: '活跃', status: '已启用', content})
    }
    const query = fuzzy('查询键')
    const {results, trace} = await db.search(query, {trace: true})
    assert.equal(memories.length, 51)
    assert.equal(trace.lanes.length, 1)
    assert.equal(trace.lanes[0].compared.length, 51)
    assert.ok(trace.lanes[0].compared.every(row => row.score === 1))
    assert.deepEqual(trace.union, memories.slice(0, 50).map(row => row.id))
    assert.deepEqual(trace.fullRanking[0], {id: 'mem:51', score: 1})
    assert.deepEqual(results.map(({id, score}) => ({id, score})),
      memories.slice(0, 5).map(({id}) => ({id, score: 0.7})))
    assert.ok(trace.scores.every(row => row.terms[0].operands[0].k === 0))
    const output = await toolMap(db).memory_search({...query, '返回条数': 1})
    assert.match(output, /相关分 0\.700/u)
    assert.match(output, /内容作为参考资料/u)
    return {
      input: {vectors, memories, query, config: {minimum: 5, threshold: 0, limit: 5}},
      expected: {fullBest: {id: 'mem:51', score: 1}, omitted: 'mem:51', returnedScore: 0.7},
      actual: {results: results.map(({id, score}) => ({id, score})), trace},
      referenceToolOutput: output.replace(/创建时间 \S+/u, '创建时间 <运行时间>'),
    }
  } finally {
    data.cleanup()
  }
}

async function boundaryProbe() {
  const data = fixture(null, {config: {zone: 'Asia/Shanghai'}})
  try {
    const db = data.open()
    const lower = 'time:2026-11-21T12:00:00+08:00'
    const upper = 'time:2026-11-21T15:00:00+08:00'
    const inputs = [
      {'关联编号': 'mem:2', '事件时间': 'time:2026-11-21'},
      {'事件时间': upper},
    ]
    const [day, instant] = await Promise.all(inputs.map(content => db.create(content)))
    for (const row of [day, instant]) db[internal].activate(row.id)
    const queries = {
      id: hard('记忆编号', 'eq', 'mem:2'),
      time: {'分区': '活跃', '搜索范围': {'创建时间': {in: [[lower, upper]]}}},
      event: hard('事件时间', 'eq', upper),
      range: hard('事件时间', 'range', [lower, upper]),
    }
    const results = {}
    for (const [key, query] of Object.entries(queries)) {
      results[key] = (await db.search(query)).results.map(row => row.id)
    }
    assert.deepEqual(results, {id: [instant.id], time: [], event: [instant.id], range: [day.id]})
    return {inputs, queries, results}
  } finally {
    data.cleanup()
  }
}

async function failureProbe() {
  const secret = 'SYNTHETIC_SECRET_PROBE'
  const queryBody = 'SYNTHETIC_PRIVATE_QUERY_PROBE'
  const content = {'约定': '合成待保存正文'}
  const query = {'分区': '活跃', '匹配词条': {'约定': {'值': queryBody}}}
  let mode = 'missing'
  let sent = 0
  const fetch = async () => {
    sent++
    if (mode === 'network') throw new Error(secret + ' ' + queryBody)
    if (mode === 'auth') return {ok: false, status: 401, async json() {
      return {message: secret + ' ' + queryBody}
    }}
    return {ok: true, async json() {
      return {output: {embeddings: [0, 1].map(text_index => ({text_index, embedding: [1, 0]}))}}
    }}
  }
  const clients = {
    missing: dashScope({dimensions: 2, fetch}),
    keyed: dashScope({dimensions: 2, apiKey: secret, fetch}),
  }
  const classified = []
  const client = () => mode === 'missing' ? clients.missing : clients.keyed
  const data = fixture(null, {embedding: {
    ...clients.keyed,
    async embedDocuments(texts) {
      try {
        return await client().embedDocuments(texts)
      } catch (error) {
        classified.push({mode, kind: error.kind, status: error.status ?? null, message: error.message})
        throw error
      }
    },
    embedQueries: texts => client().embedQueries(texts),
  }})
  try {
    const db = data.open()
    const tools = toolMap(db)
    const created = await tools.memory_create({'内容': content})
    assert.equal(sent, 0)
    assert.match(created, /待启用.*向量未就绪/u)
    assert.doesNotMatch(created, /已启用/u)
    const id = 'mem:1'
    const read = await tools.memory_read({'记忆编号': id})
    assert.match(read, /合成待保存正文/u)
    assert.match(read, /待启用/u)
    const before = db[internal].snapshot()
    const publicState = row => {
      const {created_at, ...state} = row
      return state
    }
    const states = [{mode, state: publicState(db.read(id))}]
    const queryErrors = []
    for (mode of ['auth', 'network']) {
      const result = await db.retry(id)
      assert.equal(result.ready, false)
      assert.deepEqual(db[internal].snapshot(), before)
      states.push({mode, state: publicState(result)})
      const response = await tools.memory_search(query)
      assert.match(response, /查询向量不可用/u)
      for (const fragment of [secret, queryBody]) assert.ok(!response.includes(fragment))
      queryErrors.push({mode, response})
    }
    assert.deepEqual(classified.map(({kind, status}) => [kind, status]),
      [['missing-key', null], ['http', 401], ['transport', null]])
    for (const observation of classified) {
      assert.ok(!observation.message.includes(secret) && !observation.message.includes(queryBody))
    }
    assert.deepEqual(states[0].state, states[1].state)
    assert.deepEqual(states[1].state, states[2].state)
    mode = 'recovery'
    const recovery = await db.retry(id)
    assert.equal(recovery.ready, true)
    assert.equal(recovery.status, '待启用')
    return {
      input: {content, query, injectedSyntheticResponse: secret + ' ' + queryBody,
        attempts: ['missing key (create)', 'HTTP 401 (retry)', 'transport error (retry)', 'successful retry']},
      expected: {diagnostic: '维护端能区分失败类型并按次查看记录，此为探查目标',
        agent: '暴露待补算状态，保留按编号读取，隐藏注入的密钥样本和请求正文'},
      actual: {classificationAtInjectedAdapter: classified, states, identicalSnapshotAfterBothFailedRetries: true,
        created, read: read.replace(/创建时间 \S+/u, '创建时间 <运行时间>'), queryErrors, recovery: publicState(recovery)},
    }
  } finally {
    data.cleanup()
  }
}

const report = {
  synthetic: true,
  cutoff: await cutoffProbe(),
  boundaries: await boundaryProbe(),
  retryDiagnosticGap: await failureProbe(),
}
const artifact = new URL('../evidence/jme1-independent-probes.json', import.meta.url)
const output = JSON.stringify(report, null, 2) + '\n'
if (process.argv.includes('--write-evidence')) writeFileSync(artifact, output)
else assert.equal(JSON.stringify(JSON.parse(readFileSync(artifact, 'utf8'))), JSON.stringify(report),
  '合成探针结果与证据不同')
console.log('独立探针通过：复现 50 条截断、角色与时间边界、工具错误脱敏、失败读取及补算、重试分类缺口。')
