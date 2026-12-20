import {DatabaseSync} from 'node:sqlite'
import {createHash} from 'node:crypto'
import {join} from 'node:path'
import {check, string, content, metadata, parser, defaults, errors, values, contentKey, normalizeContentValue} from './validation.js'
import {query, passes, rank, idOrder} from './query.js'
import {normalize} from './embedding.js'

const memoryColumns = `(
  id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, last_maintained_at INTEGER NOT NULL,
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
    Number.isFinite(config.feedbackPrior) && config.feedbackPrior > 0 &&
    Number.isFinite(config.feedbackBeta) && config.feedbackBeta >= 0 &&
    Number.isSafeInteger(config.feedbackRecentMs) && config.feedbackRecentMs >= 0 &&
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
      INSERT INTO memories_jme1(id, created_at, last_maintained_at, source, cwd, status, partition, presentation, content)
      SELECT id, created_at, last_maintained_at, source, cwd, status,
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
        CREATE TABLE IF NOT EXISTS maintenance (
          memory_id INTEGER PRIMARY KEY REFERENCES memories(id),
          origin TEXT, batch TEXT,
          phase TEXT NOT NULL DEFAULT 'waiting'
        );
        CREATE TABLE IF NOT EXISTS maintenance_cursors (
          lane TEXT PRIMARY KEY, memory_id INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS memory_checkpoints (
          session TEXT NOT NULL, checkpoint TEXT NOT NULL, visible TEXT NOT NULL, PRIMARY KEY(session, checkpoint)
        );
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
        CREATE TABLE IF NOT EXISTS reviews (
          id INTEGER PRIMARY KEY,
          memory_id INTEGER NOT NULL REFERENCES memories(id),
          retrieval_id TEXT NOT NULL,
          verdict TEXT NOT NULL CHECK(verdict IN ('good', 'bad')),
          reason TEXT,
          rated_at INTEGER NOT NULL,
          session_id TEXT NOT NULL,
          UNIQUE(retrieval_id, memory_id)
        );
        CREATE INDEX IF NOT EXISTS reviews_memory ON reviews(memory_id, rated_at DESC, id DESC);
        CREATE TABLE IF NOT EXISTS dreaming_lease (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1), round TEXT NOT NULL, expires INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS dreaming_progress (
          memory_id INTEGER PRIMARY KEY REFERENCES memories(id),
          round TEXT NOT NULL, updated INTEGER NOT NULL, result TEXT NOT NULL,
          seen_bad INTEGER NOT NULL, note TEXT
        );
        CREATE TABLE IF NOT EXISTS dreaming_bad_versions (
          memory_id INTEGER PRIMARY KEY REFERENCES memories(id), version INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS dreaming_changes (
          id INTEGER PRIMARY KEY, time INTEGER NOT NULL, round TEXT NOT NULL, action TEXT NOT NULL,
          memory_id INTEGER NOT NULL REFERENCES memories(id), reason TEXT NOT NULL, before TEXT, after TEXT
        );
        CREATE TABLE IF NOT EXISTS append_requests (
          memory_id INTEGER NOT NULL REFERENCES memories(id), token TEXT NOT NULL, payload TEXT NOT NULL,
          PRIMARY KEY(memory_id, token)
        );
      `)
      run('INSERT OR IGNORE INTO settings(singleton, agent, model, zone) VALUES(1, ?, ?, ?)', agentId, model, config.zone)
      const stored = state()
      check(stored.agent === agentId && stored.zone === config.zone, '库身份/时区')
      if (!all('PRAGMA table_info(memories)').some(column => column.name === 'last_maintained_at')) {
        db.exec(`ALTER TABLE memories ADD COLUMN last_maintained_at INTEGER NOT NULL DEFAULT 0;
          UPDATE memories SET last_maintained_at = created_at;`)
      }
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
  const view = `SELECT CAST(id AS TEXT) AS id, created_at, last_maintained_at, source, cwd, status, partition, presentation, content,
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
  async function vectorsFor(client, method, texts, signal) {
    if (!texts.length) return []
    const dimensions = client.dimensions
    const vectors = await client[method](texts, signal)
    if (!Array.isArray(vectors) || vectors.length !== texts.length) throw new StoreError('EMBEDDING')
    return Array.from(vectors, vector => normalize(vector, dimensions))
  }
  async function retry(id, signal) {
    signal?.throwIfAborted()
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
      vectors = await vectorsFor(client, 'embedDocuments', pending.map(row => row.raw), signal)
    } catch {
      return read(id)
    }
    signal?.throwIfAborted()
    return transaction(() => {
      assertModel()
      if (expected !== model) throw new StoreError('MODEL')
      for (const [i, row] of pending.entries()) {
        run('UPDATE entries SET vector = ? WHERE entry_id = ? AND vector IS NULL', JSON.stringify(vectors[i]), row.id)
      }
      return read(id)
    })
  }
  async function prepareCommitted(id, signal) {
    try {
      return await retry(id, signal)
    } catch (error) {
      // A competing rebuild may already have prepared this committed memory.
      if (error instanceof StoreError && error.code === 'MODEL') return read(id)
      throw error
    }
  }
  async function create(input, context = {}, origin, signal, round) {
    signal?.throwIfAborted()
    const data = content(input, parse)
    const {source, cwd} = metadata(context, parse)
    const id = transaction(() => {
      assertModel()
      const now = Date.now()
      const stmt = db.prepare('INSERT INTO memories(created_at, last_maintained_at, source, cwd, content) VALUES(?, ?, ?, ?, ?)')
      stmt.setReadBigInts(true)
      const {lastInsertRowid} = stmt.run(now, now, JSON.stringify(source), cwd, JSON.stringify(data))
      const number = String(lastInsertRowid)
      insertEntries(number, data)
      if (origin) run('INSERT INTO maintenance(memory_id, origin) VALUES(?, ?)', number, JSON.stringify(origin))
      if (round) {
        requireRound(round)
        run("UPDATE memories SET status = '已启用' WHERE id = ?", number)
        queueVectorRepair('mem:' + number, round)
        saveProgress('mem:' + number, round, '已处理', -1, '维护中新建', now)
        logChange(round, '创建', 'mem:' + number, '维护中新建并立即启用')
      }
      revise()
      return 'mem:' + number
    })
    return round ? prepareDreaming(id, signal) : prepareCommitted(id, signal)
  }
  function appendEntries(previous, delta) {
    const id = previous.id
    const merged = {...previous.content}
    for (const [key, value] of Object.entries(delta)) {
      Object.defineProperty(merged, key, {enumerable: true, configurable: true, value: Object.hasOwn(merged, key)
        ? [merged[key], value].flat() : value})
    }
    run('UPDATE memories SET content = ?, last_maintained_at = ? WHERE id = ?', JSON.stringify(merged), Date.now(), id.slice(4))
    insertEntries(id.slice(4), delta, previous.content)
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
      appendEntries(previous, delta)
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
  async function search(input, options = {}) {
    const {trace = false, visible = [], signal} = options
    const now = Object.hasOwn(options, 'now') ? options.now : Date.now()
    check(Number.isFinite(now), 'now')
    signal?.throwIfAborted()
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
      embedded = await vectorsFor(adapter, 'embedQueries', targets.map(t => t.raw), signal)
    } catch {
      if (targets.some(t => t.field === 'vector')) throw new StoreError('EMBEDDING')
      if (diagnostic) diagnostic.keyVectorsUnavailable = true
      embedded = []
    }
    signal?.throwIfAborted()
    targets.forEach(({target, field}, i) => { target[field] = embedded[i] })
    return transaction(() => {
      assertModel()
      if (expected !== model) throw new StoreError('MODEL')
      const rows = eligible(spec)
      if (diagnostic) diagnostic.eligible = rows.map(row => row.id)
      rows.forEach(populate)
      const counts = db.prepare(`SELECT count(*) FILTER (WHERE verdict = 'good') AS feedbackGood,
        count(*) FILTER (WHERE verdict = 'bad') AS feedbackBad FROM reviews
        WHERE memory_id = ? AND rated_at > ? AND rated_at >= ?`)
      const feedback = row => counts.get(row.id.slice(4), row.last_maintained_at, now - config.feedbackRecentMs)
      const results = rank(rows, spec.fuzzy, parse, config, diagnostic, feedback).slice(0, spec.limit)
        .map(({row, score}) => result(row, score))
      return {results, ...(diagnostic && {trace: diagnostic})}
    }, false)

    function result(row, score) {
      const {entries, ...memory} = row
      const low = score !== null && score < config.low
      return visible.includes(row.id) ? {id: row.id} : {...memory, score, low}
    }
  }
  function finishMemory(id, proposals) {
    const memory = read(id)
    const job = get('SELECT batch, phase FROM maintenance WHERE memory_id = ?', id.slice(4))
    if (!job?.batch || !memory.ready ||
      (memory.status !== '待启用' && job.phase !== 'relation_pending')) return false
    if (proposals !== null && Object.keys(proposals).length) {
      content(proposals, parse)
      const delta = Object.create(null)
      for (const [key, list] of Object.entries(proposals)) {
        check(Array.isArray(list) && list.every(target => target !== id &&
          read(target).status === '已启用'), '关联目标必须是库内已启用记忆')
        const previous = Object.hasOwn(memory.content, key) ? [memory.content[key]].flat() : []
        const next = [...new Set(list)].filter(value => !previous.includes(value))
        if (next.length) delta[key] = next
      }
      if (Object.keys(delta).length) appendEntries(memory, delta)
    }
    run("UPDATE memories SET status = '已启用', last_maintained_at = ? WHERE id = ? AND status <> '已启用'", Date.now(), id.slice(4))
    run('UPDATE maintenance SET phase = ? WHERE memory_id = ?', proposals === null ? 'relation_pending' : read(id).ready ? 'enabled' : 'relation_vector_pending', id.slice(4))
    revise()
    return true
  }
  const maintenance = Object.freeze({
    pending() {
      return all(view + " WHERE status = '待启用' ORDER BY memories.id").map(row => {
        const memory = decode(row)
        const job = get('SELECT origin, batch, phase FROM maintenance WHERE memory_id = ?', row.id)
        return {...memory, ...job, origin: job?.origin ? JSON.parse(job.origin) : null}
      })
    },
    seen(session, checkpoint) {
      return Boolean(get('SELECT 1 FROM memory_checkpoints WHERE session = ? AND checkpoint = ?', session, checkpoint))
    },
    enqueue(session, checkpoint, ids, visible = []) {
      return transaction(() => {
        if (checkpoint && !run('INSERT OR IGNORE INTO memory_checkpoints VALUES (?, ?, ?)', session, checkpoint, JSON.stringify(visible)).changes) return
        for (const id of ids) run(`INSERT INTO maintenance(memory_id, batch, phase) VALUES (?, ?, 'queued')
          ON CONFLICT(memory_id) DO UPDATE SET batch = excluded.batch, phase = 'queued' WHERE batch IS NULL`,
        id.slice(4), checkpoint ?? 'catch-up')
      })
    },
    visibleForBatch(batch) {
      const record = get('SELECT visible FROM memory_checkpoints WHERE checkpoint = ?', batch)
      return record ? JSON.parse(record.visible) : []
    },
    associationBacklog() {
      return all(view + " WHERE status = '已启用' AND id IN (SELECT memory_id FROM maintenance WHERE phase IN ('relation_pending', 'relation_vector_pending'))")
        .map(row => ({...decode(row), ...get('SELECT phase, batch FROM maintenance WHERE memory_id = ?', row.id)}))
    },
    workPage(lane) {
      const condition = {
        queued: "status = '待启用' AND phase IN ('queued', 'vector_pending')",
        relation_pending: "status = '已启用' AND phase = 'relation_pending'",
        relation_vector_pending: "status = '已启用' AND phase = 'relation_vector_pending'",
      }[lane]
      if (!condition) throw new TypeError('Invalid maintenance lane')
      const cursor = get('SELECT CAST(memory_id AS TEXT) AS id FROM maintenance_cursors WHERE lane = ?', lane)?.id ?? '0'
      return all(view + ` WHERE id IN (SELECT memory_id FROM maintenance WHERE batch IS NOT NULL AND ${condition})
        ORDER BY memories.id <= CAST(? AS INTEGER), memories.id LIMIT 16`, cursor)
        .map(row => ({...decode(row), ...get('SELECT phase, batch FROM maintenance WHERE memory_id = ?', row.id)}))
    },
    advance(lane, id) {
      run(`INSERT INTO maintenance_cursors VALUES (?, ?)
        ON CONFLICT(lane) DO UPDATE SET memory_id = excluded.memory_id`, lane, id.slice(4))
    },
    relationVectorsReady(id) {
      run("UPDATE maintenance SET phase = 'enabled' WHERE memory_id = ? AND phase = 'relation_vector_pending'", id.slice(4))
    },
    vectorPending(id) {
      run("UPDATE maintenance SET phase = 'vector_pending' WHERE memory_id = ? AND phase IN ('queued', 'vector_pending')", id.slice(4))
    },
    finish(id, proposals, signal) {
      signal?.throwIfAborted()
      return transaction(() => {
        assertModel()
        return finishMemory(id, proposals)
      })
    },
    finishAssociations(ids, calls, incomplete, signal) {
      signal.throwIfAborted()
      return transaction(() => {
        assertModel()
        // Enable the whole batch before writing links between its members.
        const enabled = ids.map(id => finishMemory(id, incomplete ? null : {}))
        if (!enabled.includes(true)) return
        for (const {id, key, targets} of calls) {
          const memory = read(id)
          const previous = Object.hasOwn(memory.content, key) ? [memory.content[key]].flat() : []
          const next = targets.filter(target => !previous.includes(target))
          if (memory.status !== '已启用' || !next.length ||
              !next.every(target => target !== id && read(target).status === '已启用')) continue
          appendEntries(memory, {[key]: next})
          if (!read(id).ready) {
            run(`INSERT INTO maintenance(memory_id, batch, phase) VALUES (?, 'catch-up', 'relation_vector_pending')
              ON CONFLICT(memory_id) DO UPDATE SET batch = COALESCE(batch, excluded.batch), phase = 'relation_vector_pending'
              WHERE phase <> 'relation_pending'`, id.slice(4))
          }
          revise()
        }
      })
    },
    jobs() {
      return all('SELECT CAST(memory_id AS TEXT) AS memory_id, origin, batch, phase FROM maintenance ORDER BY memory_id')
    },
    residentIds() {
      return all("SELECT CAST(id AS TEXT) AS id FROM memories WHERE status = '已启用' AND presentation = '常驻' ORDER BY memories.id")
        .map(row => 'mem:' + row.id)
    },
    setResidents(ids) {
      transaction(() => {
        for (const id of ids) check(read(id).status === '已启用', '常驻记忆须先启用')
        const target = new Set(ids)
        const current = new Set(maintenance.residentIds())
        const now = Date.now()
        for (const id of current) {
          if (!target.has(id)) run("UPDATE memories SET presentation = '普通', last_maintained_at = ? WHERE id = ?", now, id.slice(4))
        }
        for (const id of target) {
          if (!current.has(id)) run("UPDATE memories SET presentation = '常驻', last_maintained_at = ? WHERE id = ?", now, id.slice(4))
        }
      })
    },
  })
  const reviews = Object.freeze({
    recordBad({id, reason, retrievalId, sessionId, ratedAt}) {
      return transaction(() => {
        const previous = get('SELECT verdict, reason FROM reviews WHERE retrieval_id = ? AND memory_id = ?', retrievalId, id.slice(4))
        run(`INSERT INTO reviews(memory_id, retrieval_id, verdict, reason, rated_at, session_id)
          VALUES(?, ?, 'bad', ?, ?, ?)
          ON CONFLICT(retrieval_id, memory_id) DO UPDATE SET verdict = excluded.verdict,
            reason = excluded.reason, rated_at = excluded.rated_at, session_id = excluded.session_id`,
        id.slice(4), retrievalId, reason, ratedAt, sessionId)
        if (previous?.verdict !== 'bad' || previous.reason !== reason) {
          run(`INSERT INTO dreaming_bad_versions VALUES (?, 1)
            ON CONFLICT(memory_id) DO UPDATE SET version = version + 1`, id.slice(4))
        }
        return previous?.verdict === 'good'
      })
    },
    markGood({ids, retrievalId, sessionId, ratedAt}) {
      return transaction(() => {
        const insert = db.prepare(`INSERT INTO reviews(memory_id, retrieval_id, verdict, rated_at, session_id)
          VALUES(?, ?, 'good', ?, ?) ON CONFLICT(retrieval_id, memory_id) DO NOTHING`)
        return ids.filter(id => insert.run(id.slice(4), retrievalId, ratedAt, sessionId).changes > 0)
      })
    },
    unrated({ids, retrievalId}) {
      const rated = new Set(all("SELECT 'mem:' || memory_id AS id FROM reviews WHERE retrieval_id = ?", retrievalId)
        .map(row => row.id))
      return ids.filter(id => !rated.has(id))
    },
    stats(id) {
      const {good, bad} = get(`SELECT count(CASE WHEN verdict = 'good' THEN 1 END) AS good,
        count(CASE WHEN verdict = 'bad' THEN 1 END) AS bad FROM reviews WHERE memory_id = ?`, id.slice(4))
      return {good, bad}
    },
    query(id, {from, to, limit = 20, now = Date.now()} = {}) {
      const time = (value, location, end) => {
        const parsed = parse(value, location)
        check(parsed.type === 'time', location)
        return end ? parsed.end - Number(parsed.day) : parsed.start
      }
      const start = from === undefined ? Number.MIN_SAFE_INTEGER : time(from, '起始时间', false)
      const end = to === undefined ? now : time(to, '结束时间', true)
      check(start <= end, '评价时间范围')
      check(Number.isSafeInteger(limit) && limit > 0 && limit <= 20, '评价条数')
      return transaction(() => {
        read(id)
        const condition = 'FROM reviews WHERE memory_id = ? AND rated_at BETWEEN ? AND ?'
        const args = [id.slice(4), start, end]
        const {good, bad} = get(`SELECT count(CASE WHEN verdict = 'good' THEN 1 END) AS good,
          count(CASE WHEN verdict = 'bad' THEN 1 END) AS bad ${condition}`, ...args)
        const rows = all(`SELECT verdict, reason, rated_at AS ratedAt, session_id AS sessionId,
          retrieval_id AS retrievalId ${condition} ORDER BY rated_at DESC, id DESC LIMIT ?`, ...args, limit)
          .map(({reason, ...row}) => row.verdict === 'bad' ? {...row, reason} : row)
        const total = get('SELECT count(*) AS n FROM reviews WHERE memory_id = ?', id.slice(4)).n
        return {good, bad, omitted: good + bad - rows.length, outside: total - good - bad, rows}
      }, false)
    },
    unaddressedBad(id, maintainedAt) {
      return all(`SELECT verdict, reason, rated_at FROM reviews
        WHERE memory_id = ? AND verdict = 'bad' AND rated_at > ?
        ORDER BY rated_at DESC, id DESC LIMIT 3`, id.slice(4), maintainedAt)
    },
    recent(id) {
      return all(`SELECT id, CAST(memory_id AS TEXT) AS memory_id, retrieval_id, verdict, reason, rated_at, session_id
        FROM reviews WHERE memory_id = ? ORDER BY rated_at DESC, id DESC LIMIT 5`, id.slice(4)).map(row => ({...row}))
    },
  })
  function logChange(round, action, id, reason, before, after) {
    run('INSERT INTO dreaming_changes(time, round, action, memory_id, reason, before, after) VALUES (?, ?, ?, ?, ?, ?, ?)',
      Date.now(), round, action, id.slice(4), reason, JSON.stringify(before ?? null), JSON.stringify(after ?? null))
  }
  function saveProgress(id, round, result, version, note, now = Date.now()) {
    run(`INSERT INTO dreaming_progress VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(memory_id) DO UPDATE SET round = excluded.round, updated = excluded.updated,
        result = excluded.result, seen_bad = excluded.seen_bad, note = excluded.note`,
    id.slice(4), round, now, result, version, note ?? null)
    if (result === '已处理') run('UPDATE memories SET last_maintained_at = ? WHERE id = ?', now, id.slice(4))
  }
  function queueVectorRepair(id, round) {
    const row = read(id)
    if (row.status !== '已启用' || row.ready) return
    // Reuse the enabled-memory vector lane without scheduling an association call.
    run(`INSERT INTO maintenance(memory_id, batch, phase) VALUES (?, ?, 'relation_vector_pending')
      ON CONFLICT(memory_id) DO UPDATE SET batch = coalesce(maintenance.batch, excluded.batch),
        phase = excluded.phase WHERE maintenance.phase <> 'relation_pending'`, id.slice(4), round)
  }
  async function prepareDreaming(id, signal) {
    const row = await prepareCommitted(id, signal)
    signal?.throwIfAborted()
    if (row.ready) transaction(() => {
      if (read(id).ready) maintenance.relationVectorsReady(id)
    })
    return row
  }
  function requireRound(round) {
    check(get('SELECT 1 FROM dreaming_lease WHERE round = ? AND expires > ?', round, Date.now()), '维护轮次已结束')
  }
  function enabled(id) {
    const row = read(id)
    check(row.status === '已启用', id + ' 须已启用')
    return row
  }
  const dreaming = Object.freeze({
    begin(round, {now, recentMs, batchSize, minBad, maxMs}) {
      return transaction(() => {
        const clock = Date.now()
        if (get('SELECT 1 FROM dreaming_lease WHERE expires > ?', clock)) return []
        const batch = all(`
          WITH candidates AS (
            SELECT CAST(m.id AS TEXT) AS id, m.id AS number, p.note, p.updated, job.phase,
              coalesce(v.version, 0) AS version,
              (SELECT count(*) FROM reviews WHERE memory_id = m.id AND verdict = 'bad'
                AND rated_at BETWEEN ? AND ?) AS bad,
              coalesce(p.result = '待继续', 0) AS continued,
              p.memory_id IS NULL AS fresh, coalesce(p.seen_bad, -1) AS seen
            FROM memories m LEFT JOIN dreaming_progress p ON m.id = p.memory_id
              LEFT JOIN dreaming_bad_versions v ON m.id = v.memory_id
              LEFT JOIN maintenance job ON m.id = job.memory_id WHERE m.status = '已启用'
          )
          SELECT *, CASE WHEN continued THEN 0 WHEN bad >= ? AND version > seen THEN 1 ELSE 2 END AS priority
          FROM candidates WHERE continued OR (bad >= ? AND version > seen) OR fresh
          ORDER BY priority, CASE WHEN priority = 0 THEN updated END,
            CASE WHEN priority = 1 THEN bad END DESC, number LIMIT ?`, now - recentMs, now, minBad, minBad, batchSize)
        if (!batch.length) return []
        run('INSERT OR REPLACE INTO dreaming_lease VALUES (1, ?, ?)', round, clock + maxMs + 5000)
        return batch.map(({id, ...item}) => ({...item, row: read('mem:' + id)}))
      })
    },
    end(round, batch, marked) {
      transaction(() => {
        if (!get('SELECT 1 FROM dreaming_lease WHERE round = ?', round)) return
        for (const item of batch) {
          if (!marked.has(item.row.id)) saveProgress(item.row.id, round, '待继续', item.seen, item.note)
        }
        run('DELETE FROM dreaming_lease WHERE round = ?', round)
      })
    },
    mark(round, updates) {
      transaction(() => {
        requireRound(round)
        for (const {id, result, version, note} of updates) {
          saveProgress(id, round, result, version, note)
          logChange(round, '标记进度', id, note || result, undefined, result)
        }
      })
    },
    create(input, round, signal) {
      return create(input, {}, undefined, signal, round)
    },
    async maintain(round, {id, action, key, value, original}, signal, measure, limit) {
      signal.throwIfAborted()
      contentKey(key, '键')
      check(!/^(?:time|path|mem):/u.test(key), '键')
      const normalized = normalizeContentValue(value, parse, '值')
      const nextValues = [normalized].flat()
      const beforeValues = action === '修改'
        ? [normalizeContentValue(original, parse, '原值')].flat() : nextValues
      const change = transaction(() => {
        requireRound(round)
        assertModel()
        const row = read(id)
        const before = Object.hasOwn(row.content, key) ? row.content[key] : null
        const residentIds = row.presentation === '常驻' ? maintenance.residentIds() : []
        const usage = residentIds.length ? measure(residentIds) : 0
        const reason = action === '追加' ? '补充词条' : '修正记录或关联'
        if (action === '追加') {
          appendEntries(row, {[key]: normalized})
        } else {
          const remaining = before === null ? [] : [before].flat()
          let first = remaining.length
          for (const wanted of beforeValues) {
            const index = remaining.indexOf(wanted)
            check(index >= 0, id + ' 的原词条值不存在')
            first = Math.min(first, index)
            remaining.splice(index, 1)
          }
          if (action === '修改') remaining.splice(first, 0, ...nextValues)
          const {content: data} = row
          if (remaining.length) data[key] = remaining.length === 1 ? remaining[0] : remaining
          else delete data[key]
          if (JSON.stringify(data[key]) === JSON.stringify(before)) {
            return {id, action, key, before, after: before}
          }
          run('UPDATE memories SET content = ?, last_maintained_at = ? WHERE id = ?', JSON.stringify(data), Date.now(), id.slice(4))
          const vectors = all('SELECT role, raw, vector FROM entries WHERE memory_id = ? AND key = ? AND vector IS NOT NULL',
            id.slice(4), key)
          run('DELETE FROM entries WHERE memory_id = ? AND key = ?', id.slice(4), key)
          if (remaining.length) {
            insertEntries(id.slice(4), {[key]: data[key]})
            for (const {role, raw, vector} of vectors) {
              run('UPDATE entries SET vector = ? WHERE memory_id = ? AND key = ? AND role = ? AND raw = ? AND vector IS NULL',
                vector, id.slice(4), key, role, raw)
            }
          }
        }
        if (residentIds.length) {
          const projected = measure(residentIds)
          check(projected <= Math.max(usage, limit), id + ` 的常驻占用将从 ${usage} 增至 ${projected}，上限 ${limit}`)
        }
        const data = read(id).content
        const after = Object.hasOwn(data, key) ? data[key] : null
        logChange(round, action, id, reason, {key, value: before}, {key, value: after})
        queueVectorRepair(id, round)
        revise()
        return {id, action, key, before, after}
      })
      const {ready} = await prepareDreaming(id, signal)
      return {...change, ready}
    },
    move(round, ids, target) {
      return transaction(() => {
        requireRound(round)
        return ids.map(id => {
          const before = enabled(id).partition
          if (before !== target) {
            run('UPDATE memories SET partition = ?, last_maintained_at = ? WHERE id = ?', target, Date.now(), id.slice(4))
            logChange(round, '移区', id, '调整直接检索范围', before, target)
          }
          return {id, before, after: target, changed: before !== target}
        })
      })
    },
    updateResidents(round, add, remove, measure, limit) {
      return transaction(() => {
        requireRound(round)
        const ids = maintenance.residentIds()
        const usage = measure(ids)
        for (const id of add) enabled(id)
        for (const id of remove) read(id)
        const added = add.filter(id => !ids.includes(id))
        const removed = remove.filter(id => ids.includes(id))
        const target = [...ids.filter(id => !removed.includes(id)), ...added]
          .sort((a, b) => idOrder({id: a}, {id: b}))
        const projected = measure(target)
        if (projected > limit && (added.length || removed.length)) return {ok: false, ids, usage, limit, projected}
        for (const [changed, previous, next] of [[added, '普通', '常驻'], [removed, '常驻', '普通']]) {
          for (const id of changed) {
            run('UPDATE memories SET presentation = ?, last_maintained_at = ? WHERE id = ?', next, Date.now(), id.slice(4))
            logChange(round, '调整常驻', id, next === '常驻' ? '加入常驻评估名单' : '移出常驻评估名单', previous, next)
          }
        }
        return {ok: true, ids: target, usage: projected, limit, added, removed}
      })
    },
  })
  return Object.freeze({
    create, append, read, search, retry, rebuildVectors, maintenance, reviews, dreaming, close: () => db.close(),
    [internal]: {
      activate(id, partition = '活跃') {
        check(['活跃', '历史'].includes(partition), '分区')
        read(id)
        run(`UPDATE memories SET status = '已启用', partition = ?, last_maintained_at = ?
          WHERE id = ? AND (status <> '已启用' OR partition <> ?)`, partition, Date.now(), id.slice(4), partition)
      },
      dreamingRecords() {
        return {
          changes: all("SELECT time, round, action, 'mem:' || memory_id AS id, reason, before, after FROM dreaming_changes ORDER BY dreaming_changes.id")
            .map(row => ({...row, before: JSON.parse(row.before), after: JSON.parse(row.after)})),
          progress: all("SELECT 'mem:' || memory_id AS id, round, result, note FROM dreaming_progress"),
        }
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
