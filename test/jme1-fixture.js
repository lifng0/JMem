import {readdirSync} from 'node:fs'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {agentTools, fakeEmbedding} from '../src/index.js'
import {internal} from '../src/store.js'
import {fixture} from './fixtures.js'

const vectors = {
  '场景': [0, 0, 1], '沟通偏好': [0, 1, 0],
  '项目讨论': [1, 0, 0], '先给判断再讲取舍': [0, 1, 0], '合成杂项': [0, 0, 1], '开放键': [0, 0, 1],
}
const rows = [
  ['2026-11-01T00:00:00+08:00', '活跃', 'F:/Github/JMem', {'场景': '项目讨论', '沟通偏好': '先给判断再讲取舍'}],
  ['2026-11-02T00:00:00+08:00', '活跃', 'F:/Other', {'场景': '合成杂项', '关联': 'mem:1'}],
  ['2026-11-03T00:00:00+08:00', '活跃', 'F:/Github/JMem/notes', {'场景': '合成杂项', '事件时间': 'time:2026-11-01'}],
  ['2026-11-04T00:00:00+08:00', '活跃', null, {'场景': '合成杂项', '内容': '开放键', '系统': '开放键'}],
  ['2026-11-01T00:00:00+08:00', '历史', 'F:/Github/JMem', {'场景': '项目讨论'}],
  ['2026-11-01T00:00:00+08:00', null, 'F:/Github/JMem', {'场景': '项目讨论'}],
  ['2026-12-01T00:00:00+08:00', '活跃', 'F:/Github/JMem', {'场景': '项目讨论'}],
  ['2026-12-02T00:00:00+08:00', '活跃', 'F:/Foo', {'标签': '目录自身'}],
  ['2026-12-03T00:00:00+08:00', '活跃', 'F:/Foo/child/deep', {'标签': '后代'}],
  ['2026-12-04T00:00:00+08:00', '活跃', 'F:/Foobar', {'标签': '相似目录名'}],
  ['2026-12-05T00:00:00+08:00', '活跃', 'G:/Foo', {'标签': '不同盘符'}],
]
const sessions = ['synthetic-a', 'synthetic-b', 'synthetic-c', null, 'synthetic-a',
  'synthetic-b', 'synthetic-c', 'synthetic-a', 'synthetic-b', 'synthetic-c', null]
export async function searchFixture(t) {
  const data = fixture(null, {embedding: fakeEmbedding({dimensions: 3, vectors})})
  try {
    const db = data.open()
    const seed = []
    for (const [createdAt, partition, cwd, content] of rows) {
      const sessionId = sessions[seed.length]
      const source = sessionId === null ? null : {sessionId, seq: seed.length}
      const {id} = await db.create(content, {cwd, source})
      if (partition) db[internal].activate(id, partition)
      seed.push({id, createdAt, cwd, source, partition: partition ?? '活跃',
        status: partition ? '已启用' : '待启用', content})
    }
    // Fixture-only clock setup. Runtime create continues to use the system clock.
    const file = readdirSync(data.directory).find(name => name.endsWith('.sqlite'))
    const connection = new DatabaseSync(join(data.directory, file))
    try {
      const set = connection.prepare('UPDATE memories SET created_at = ? WHERE id = ?')
      for (const row of seed) set.run(Date.parse(row.createdAt), row.id.slice(4))
    } finally {
      connection.close()
    }
    let captured
    const tools = Object.fromEntries(agentTools({
      create: db.create, read: db.read,
      async search(input, options) {
        captured = await db.search(input, {...options, trace: true})
        return captured
      },
    }).map(tool => [tool.name, tool.run]))
    async function call(tool, input) {
      if (!['memory_create', 'memory_read', 'memory_search'].includes(tool)) throw Error('Unsupported fixture tool')
      captured = undefined
      const rawToolOutput = await tools[tool](input)
      return {rawToolOutput, ...(captured && {structuredSearch: captured})}
    }
    t?.after(data.cleanup)
    return {...data, db, call, fixture: {zone: 'Asia/Shanghai', fixedVectors: vectors,
      fallbackVectors: 'deterministic fakeEmbedding', records: seed}}
  } catch (error) {
    data.cleanup()
    throw error
  }
}
