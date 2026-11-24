import {mkdtempSync, rmSync} from 'node:fs'
import {resolve} from 'node:path'
import {openMemory, fakeEmbedding} from '../src/index.js'
import {internal} from '../src/store.js'

export function fixture(t, options = {}) {
  const directory = mkdtempSync(resolve('.jmem-test-'))
  const handles = []
  const embedding = options.embedding ?? fakeEmbedding()
  function open(overrides = {}) {
    const db = openMemory({directory, agentId: 'synthetic-agent', ...options, embedding, ...overrides})
    handles.push(db)
    return db
  }
  function cleanup() {
    for (const db of handles.reverse()) {
      try { db.close() } catch {}
    }
    rmSync(directory, {recursive: true})
  }
  t?.after(cleanup)
  return {directory, open, cleanup}
}
const unit = x => [x, Math.sqrt(1 - x * x), 0]
export const handEmbedding = fakeEmbedding({dimensions: 3, vectors: {
  '约定': [1, 0, 0], '异名': [0, 1, 0], '卡片': [1, 0, 0], '暗号甲': unit(0.9),
  '暗号乙': unit(0.85), '沙盘': [0, 0, 1], '合成推测': [0, 0, 1], '干扰': [-1, 0, 0], '次选': unit(0.3),
}})
export async function scenario(t) {
  const f = fixture(t, {embedding: handEmbedding, config: {minimum: 1, thresholds: {text: 0.8}}})
  const db = f.open()
  const target = await db.create({'约定': '卡片', '场景': '沙盘', '适用条件': '仅蓝色回合',
    '事件日期': 'time:2026-11-21', '目录': 'path:F:/Synthetic/round'}, {
    source: {sessionId: 'synthetic-session', seq: 0}, cwd: 'F:/Synthetic',
  })
  const baseline = db[internal].snapshot()
  await db.append(target.id, {'记录': '合成推测', '引用': 'mem:77'}, 'synthetic-append')
  db[internal].activate(target.id)
  for (const [word, partition, scene] of [
    ['卡片', '活跃', '沙盘'], ['次选', '活跃', '沙盘'], ['干扰', '活跃', '沙盘'],
    ['卡片', '历史', '沙盘'], ['卡片', '活跃', '仓库'], ['卡片', null, '沙盘'],
  ]) {
    const row = await db.create({'异名': word, '场景': scene})
    if (partition) db[internal].activate(row.id, partition)
  }
  const input = {'分区': '活跃', '搜索范围': {'场景': {op: 'eq', '值': '沙盘'}},
    '匹配词条': {'约定': {'值': ['暗号甲', '暗号乙', '暗号甲']},
      '缺失编号': {'值': 'mem:88', '权重': 3}}}
  return {...f, db, target, baseline, input}
}
