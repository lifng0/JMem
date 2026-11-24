import {DatabaseSync} from 'node:sqlite'
import {createHash} from 'node:crypto'
import {join} from 'node:path'

// Schema from the shipped pre-JME-1 store, with only synthetic seed data.
export function legacyDatabase(directory, agent) {
  const file = join(directory, createHash('sha256').update(JSON.stringify(agent)).digest('hex') + '.sqlite')
  const db = new DatabaseSync(file)
  db.exec(`
    CREATE TABLE settings (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1), agent TEXT NOT NULL,
      model TEXT NOT NULL, zone TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL,
      source TEXT, cwd TEXT, status TEXT NOT NULL DEFAULT '待启用',
      partition TEXT NOT NULL DEFAULT '当前', presentation TEXT NOT NULL DEFAULT '普通',
      content TEXT NOT NULL
    );
    CREATE TABLE entries (
      entry_id INTEGER PRIMARY KEY AUTOINCREMENT,
      memory_id INTEGER NOT NULL REFERENCES memories(id),
      key TEXT NOT NULL, role TEXT NOT NULL, raw TEXT NOT NULL, type TEXT NOT NULL, vector TEXT
    );
    CREATE INDEX entries_memory ON entries(memory_id);
    CREATE INDEX memories_partition ON memories(status, partition);
    CREATE TABLE append_requests (
      memory_id INTEGER NOT NULL REFERENCES memories(id), token TEXT NOT NULL, payload TEXT NOT NULL,
      PRIMARY KEY(memory_id, token)
    );
    INSERT INTO memories(id, created_at, source, cwd, status, content) VALUES
      (3, 1793462400000, '{"sessionId":"synthetic-legacy","seq":7}', 'F:/Legacy', '已启用', '{"笔记":["合成旧库","合成追加"]}'),
      (5, 1793462400000, NULL, NULL, '待启用', '{"笔记":"合成待补"}'),
      (8, 1793462400000, NULL, NULL, '已启用', '{"笔记":"合成历史"}');
    UPDATE memories SET partition = '历史' WHERE id = 8;
    UPDATE sqlite_sequence SET seq = 10 WHERE name = 'memories';
    INSERT INTO entries(memory_id, key, role, raw, type, vector) VALUES
      (3, '笔记', 'key', '笔记', 'text', '[1,0]'), (3, '笔记', 'value', '合成旧库', 'text', '[1,0]'),
      (3, '笔记', 'value', '合成追加', 'text', '[1,0]'),
      (5, '笔记', 'key', '笔记', 'text', NULL), (5, '笔记', 'value', '合成待补', 'text', NULL),
      (8, '笔记', 'key', '笔记', 'text', '[1,0]'), (8, '笔记', 'value', '合成历史', 'text', '[1,0]');
    INSERT INTO append_requests VALUES(3, 'synthetic-old-token', '[["笔记","合成追加"]]');
  `)
  db.prepare('INSERT INTO settings VALUES (1, ?, ?, ?, 7)').run(
    agent, JSON.stringify(['synthetic', 'synthetic-hash', 2]), 'Asia/Shanghai')
  db.close()
  return file
}
