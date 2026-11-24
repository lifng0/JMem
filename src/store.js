import {DatabaseSync} from 'node:sqlite'
import {createHash} from 'node:crypto'
import {join} from 'node:path'
import {check, string, content, metadata, parser, defaults, errors, values} from './validation.js'
import {query, passes, rank, idOrder} from './query.js'
import {normalize} from './embedding.js'

const memoryColumns = `(
  id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL,
  source TEXT, cwd TEXT, status TEXT NOT NULL DEFAULT '待启用',
  partition TEXT NOT NULL DEFAULT '活跃' CHECK(partition IN ('活跃', '历史')),
  presentation TEXT NOT NULL DEFAULT '普通', content TEXT NOT NULL
)`

export const internal = Symbol('local verification')
export class StoreError extends Error {
  constructor(code) {
    super(errors[code])
    this.code = code
  }
}
function signature(adapter) {
  string(adapter?.model, 'embedding.model')
  check(Number.isSafeInteger(adapter.dimensions) && adapter.dimensions > 0, 'embedding.dimensions')
  check(typeof adapter.embedDocuments === 'function' && typeof adapter.embedQueries === 'function', 'embedding')
  return JSON.stringify([adapter.identity ?? null, adapter.model, adapter.dimensions])
}
function settings(options) {
  const config = {...defaults, ...options, thresholds: {...defaults.thresholds, ...options?.thresholds}}
  const probability = n => Number.isFinite(n) && n >= 0 && n <= 1
  const integer = n => Number.isSafeInteger(n) && n > 0
  check(probability(config.lambda) && probability(config.low) && Object.values(config.thresholds).every(probability) &&
    integer(config.minimum) && config.minimum <= 50 && integer(config.limit) && integer(config.maxLimit) &&
    config.limit <= config.maxLimit && Number.isFinite(config.tau) && config.tau > 0 &&
    ['newest', 'oldest'].includes(config.rangeOrder), '检索配置')
  return config
}
export function openMemory({directory, agentId, embedding, config: options}) {
  string(agentId, 'agentId')
  string(directory, 'directory')
  const config = settings(options)
  const parse = parser(config.zone)
  let adapter = embedding
  let model = signature(adapter)
  const file = join(directory, createHash('sha256').update(JSON.stringify(agentId)).digest('hex') + '.sqlite')
  const db = new DatabaseSync(file, {timeout: 5000, enableForeignKeyConstraints: false})
  const run = (sql, ...args) => db.prepare(sql).run(...args)
  const get = (sql, ...args) => db.prepare(sql).get(...args)
  const all = (sql, ...args) => db.prepare(sql).all(...args)
  function transaction(work, write = true) {
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
    try {
      const result = work()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  // Only the shipped legacy layout is migrated. Keep child references at memories(id).
  function migratePartition() {
    const partition = all('PRAGMA table_info(memories)').find(column => column.name === 'partition')
    if (partition.dflt_value !== "'当前'") return
    db.exec(`
      CREATE TABLE memories_jme1 ${memoryColumns};
      INSERT INTO memories_jme1(id, created_at, source, cwd, status, partition, presentation, content)
      SELECT id, created_at, source, cwd, status,
        CASE partition WHEN '当前' THEN '活跃' ELSE partition END, presentation, content FROM memories;
      INSERT INTO sqlite_sequence(name, seq)
      SELECT 'memories_jme1', seq FROM sqlite_sequence WHERE name = 'memories'
        AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'memories_jme1');
      UPDATE sqlite_sequence SET seq = max(seq, coalesce(
        (SELECT seq FROM sqlite_sequence WHERE name = 'memories'), 0)) WHERE name = 'memories_jme1';
      DROP TABLE memories;
      ALTER TABLE memories_jme1 RENAME TO memories;
      CREATE INDEX memories_partition ON memories(status, partition);
    `)
    check(!get('PRAGMA foreign_key_check'), '旧库外键完整性')
  }
  try {
    transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS settings (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
          agent TEXT NOT NULL, model TEXT NOT NULL, zone TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS memories ${memoryColumns};
        CREATE TABLE IF NOT EXISTS entries (
          entry_id INTEGER PRIMARY KEY AUTOINCREMENT,
          memory_id INTEGER NOT NULL REFERENCES memories(id),
          key TEXT NOT NULL, role TEXT NOT NULL, raw TEXT NOT NULL, type TEXT NOT NULL, vector TEXT
        );
        CREATE INDEX IF NOT EXISTS entries_memory ON entries(memory_id);
        CREATE INDEX IF NOT EXISTS memories_partition ON memories(status, partition);
        CREATE TABLE IF NOT EXISTS append_requests (
          memory_id INTEGER NOT NULL REFERENCES memories(id), token TEXT NOT NULL, payload TEXT NOT NULL,
          PRIMARY KEY(memory_id, token)
        );
      `)
      run('INSERT OR IGNORE INTO settings(singleton, agent, model, zone) VALUES(1, ?, ?, ?)', agentId, model, config.zone)
      const stored = state()
      check(stored.agent === agentId && stored.zone === config.zone, '库身份/时区')
      migratePartition()
    })
    db.exec('PRAGMA foreign_keys = ON')
  } catch (error) {
    db.close()
    throw error
  }
  function state() {
    return get('SELECT * FROM settings')
  }
  function assertModel() {
    if (state().model !== model || signature(adapter) !== model) throw new StoreError('MODEL')
  }
  function revise() {
    run('UPDATE settings SET revision = revision + 1')
  }
  const view = `SELECT CAST(id AS TEXT) AS id, created_at, source, cwd, status, partition, presentation, content,
    NOT EXISTS (SELECT 1 FROM entries WHERE memory_id = memories.id AND type = 'text' AND vector IS NULL) AS ready
    FROM memories`
  function decode(row) {
    const source = JSON.parse(row.source)
    return {...row, id: 'mem:' + row.id, source, session_id: source?.sessionId ?? null,
      content: JSON.parse(row.content), ready: Boolean(row.ready)}
  }
  function read(id) {
    check(parse(id, '记忆编号').type === 'mem', '记忆编号')
    const row = get(view + ' WHERE id = ?', id.slice(4))
    if (!row) throw new StoreError('NOT_FOUND')
    return decode(row)
  }
  function insertEntries(id, delta, original = {}) {
    const insert = db.prepare('INSERT INTO entries(memory_id, key, role, raw, type) VALUES(?, ?, ?, ?, ?)')
    for (const [key, field] of Object.entries(delta)) {
      if (!Object.hasOwn(original, key)) insert.run(id, key, 'key', key, 'text')
      for (const value of values(field, parse, key)) insert.run(id, key, 'value', value.raw, value.type)
    }
  }
  async function vectorsFor(client, method, texts) {
    if (!texts.length) return []
    const dimensions = client.dimensions
    const vectors = await client[method](texts)
    if (!Array.isArray(vectors) || vectors.length !== texts.length) throw new StoreError('EMBEDDING')
    return Array.from(vectors, vector => normalize(vector, dimensions))
  }
  async function retry(id) {
    const client = adapter
    const expected = model
    const pending = transaction(() => {
      assertModel()
      read(id)
      return all(`SELECT CAST(entry_id AS TEXT) AS id, raw FROM entries
        WHERE memory_id = ? AND type = 'text' AND vector IS NULL ORDER BY entry_id`, id.slice(4))
    }, false)
    let vectors
    try {
      vectors = await vectorsFor(client, 'embedDocuments', pending.map(row => row.raw))
    } catch {
      return read(id)
    }
    return transaction(() => {
      assertModel()
      if (expected !== model) throw new StoreError('MODEL')
      for (const [i, row] of pending.entries()) {
        run('UPDATE entries SET vector = ? WHERE entry_id = ? AND vector IS NULL', JSON.stringify(vectors[i]), row.id)
      }
      return read(id)
    })
  }
  async function prepareCommitted(id) {
    try {
      return await retry(id)
    } catch (error) {
      // A competing rebuild may already have prepared this committed memory.
      if (error instanceof StoreError && error.code === 'MODEL') return read(id)
      throw error
    }
  }
  async function create(input, context = {}) {
    const data = content(input, parse)
    const {source, cwd} = metadata(context, parse)
    const id = transaction(() => {
      assertModel()
      const stmt = db.prepare('INSERT INTO memories(created_at, source, cwd, content) VALUES(?, ?, ?, ?)')
      stmt.setReadBigInts(true)
      const {lastInsertRowid} = stmt.run(Date.now(), JSON.stringify(source), cwd, JSON.stringify(data))
      const number = String(lastInsertRowid)
      insertEntries(number, data)
      revise()
      return 'mem:' + number
    })
    return prepareCommitted(id)
  }
  async function append(id, input, token) {
    const delta = content(input, parse)
    if (token !== undefined) string(token, '追加重试标识')
    const payload = JSON.stringify(Object.entries(delta).sort(([a], [b]) => a < b ? -1 : Number(a !== b)))
    transaction(() => {
      assertModel()
      const previous = read(id)
      if (token !== undefined) {
        const saved = get('SELECT payload FROM append_requests WHERE memory_id = ? AND token = ?', id.slice(4), token)
        if (saved) {
          check(saved.payload === payload, '追加重试标识')
          return
        }
        run('INSERT INTO append_requests VALUES(?, ?, ?)', id.slice(4), token, payload)
      }
      const merged = {...previous.content}
      for (const [key, value] of Object.entries(delta)) {
        Object.defineProperty(merged, key, {enumerable: true, configurable: true, value: Object.hasOwn(merged, key)
          ? [merged[key], value].flat() : value})
      }
      run('UPDATE memories SET content = ? WHERE id = ?', JSON.stringify(merged), id.slice(4))
      insertEntries(id.slice(4), delta, previous.content)
      revise()
    })
    return prepareCommitted(id)
  }
  async function rebuildVectors(next = adapter) {
    const nextModel = signature(next)
    const snapshot = transaction(() => ({
      ...state(), entries: all("SELECT CAST(entry_id AS TEXT) AS id, raw FROM entries WHERE type = 'text' ORDER BY entry_id"),
    }), false)
    const vectors = await vectorsFor(next, 'embedDocuments', snapshot.entries.map(row => row.raw))
    transaction(() => {
      const current = state()
      if (current.revision !== snapshot.revision || current.model !== snapshot.model ||
          signature(next) !== nextModel) throw new StoreError('MODEL')
      for (const [i, row] of snapshot.entries.entries()) {
        run('UPDATE entries SET vector = ? WHERE entry_id = ?', JSON.stringify(vectors[i]), row.id)
      }
      run('UPDATE settings SET model = ?', nextModel)
      revise()
    })
    adapter = next
    model = nextModel
  }
  function populate(row) {
    const rows = all('SELECT key, role, raw, vector FROM entries WHERE memory_id = ? ORDER BY entry_id', row.id.slice(4))
    const keys = new Map(rows.filter(entry => entry.role === 'key').map(entry => [entry.key, JSON.parse(entry.vector)]))
    row.entries = rows.filter(entry => entry.role === 'value').map(entry => ({
      key: entry.key, keyVector: keys.get(entry.key),
      value: {...parse(entry.raw, entry.key), vector: JSON.parse(entry.vector)},
    }))
  }
  function eligible(spec) {
    const byPartition = spec.partition === '所有区' ? [] : [spec.partition]
    return all(view + " WHERE status = '已启用'" + (byPartition.length ? ' AND partition = ?' : ''), ...byPartition)
      .map(decode).filter(row => passes(row, spec.hard, parse))
  }
  async function search(input, {trace = false, visible = []} = {}) {
    const spec = query(input, parse, config)
    const diagnostic = trace === true ? {lanes: [], scores: []} : undefined
    if (!spec.fuzzy.length) return transaction(() => {
      const rows = eligible(spec)
      if (diagnostic) diagnostic.eligible = rows.map(row => row.id)
      const order = config.rangeOrder === 'oldest' ? 1 : -1
      rows.sort((a, b) => order * (a.created_at - b.created_at) || idOrder(a, b))
      return {results: rows.slice(0, spec.limit).map(row => result(row, null)), ...(diagnostic && {trace: diagnostic})}
    }, false)
    const expected = model
    assertModel()
    const targets = spec.fuzzy.flatMap(condition => [
      ...(condition.system ? [] : [{target: condition, field: 'keyVector', raw: condition.key}]),
      ...condition.operands.filter(v => v.type === 'text').map(target => ({target, field: 'vector', raw: target.raw})),
    ])
    // Typed values can still rank by an identical key when the query key vector is unavailable.
    let embedded
    try {
      embedded = await vectorsFor(adapter, 'embedQueries', targets.map(t => t.raw))
    } catch {
      if (targets.some(t => t.field === 'vector')) throw new StoreError('EMBEDDING')
      if (diagnostic) diagnostic.keyVectorsUnavailable = true
      embedded = []
    }
    targets.forEach(({target, field}, i) => { target[field] = embedded[i] })
    return transaction(() => {
      assertModel()
      if (expected !== model) throw new StoreError('MODEL')
      const rows = eligible(spec)
      if (diagnostic) diagnostic.eligible = rows.map(row => row.id)
      rows.forEach(populate)
      const results = rank(rows, spec.fuzzy, parse, config, diagnostic).slice(0, spec.limit)
        .map(({row, score}) => result(row, score))
      return {results, ...(diagnostic && {trace: diagnostic})}
    }, false)

    function result(row, score) {
      const {entries, ...memory} = row
      const low = score !== null && score < config.low
      return visible.includes(row.id) ? {id: row.id} : {...memory, score, low}
    }
  }
  return Object.freeze({
    create, append, read, search, retry, rebuildVectors, close: () => db.close(),
    [internal]: {
      activate(id, partition = '活跃') {
        check(['活跃', '历史'].includes(partition), '分区')
        read(id)
        run("UPDATE memories SET status = '已启用', partition = ? WHERE id = ?", partition, id.slice(4))
      },
      snapshot() {
        return transaction(() => ({
          settings: state(), memories: all(view + ' ORDER BY memories.id').map(decode),
          entries: all('SELECT * FROM entries ORDER BY entry_id'),
        }), false)
      },
    },
  })
}
