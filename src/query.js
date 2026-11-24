import {check, object, values, contentKey, fields} from './validation.js'

export const systemTypes = Object.freeze({
  '记忆编号': 'mem', '创建时间': 'time', '创建时工作目录': 'path',
  '来源会话': 'text', '启用状态': 'text', '分区': 'text', '呈现方式': 'text',
})
export const partitions = Object.freeze(['活跃', '历史', '所有区'])
export const systemAliases = Object.freeze(Object.fromEntries(Object.entries(fields).map(([key, alias]) => [alias, key])))
export const obsoleteSystemKeys = Object.freeze(
  [...Object.keys(fields), ...Object.keys(systemAliases)].map(key => '系统.' + key))
const obsoleteSystemKeySet = new Set(obsoleteSystemKeys)
export function query(input, parse, config) {
  object(input, '搜索参数')
  check(!Object.hasOwn(input, '模糊条件'), '模糊条件已停用，请改用匹配词条并直接填写键名')
  object(input, '搜索参数', ['分区', '搜索范围', '匹配词条', '返回条数'])
  const {'分区': partition, '返回条数': limit = config.limit} = input
  check(partition !== '当前', '旧分区当前已停用，请改用活跃')
  check(partitions.includes(partition), '分区')
  check(Number.isSafeInteger(limit) && limit > 0 && limit <= config.maxLimit, '返回条数')

  function interval(raw, at) {
    check(Array.isArray(raw) && raw.length === 2, at)
    const [lo, hi] = values(raw, parse, at)
    check(lo.type === 'time' && hi.type === 'time' && lo.start < hi.start, at)
    return [lo, hi]
  }
  function conditions(name, fuzzy) {
    const map = object(Object.hasOwn(input, name) ? input[name] : {}, name)
    const seen = new Set()
    return Object.entries(map).map(([rawKey, condition], i) => {
      const at = name + '[' + i + ']'
      check(!obsoleteSystemKeySet.has(rawKey), name + '：请去掉系统.前缀，直接填写键名')
      if (rawKey === '系统' || rawKey === '内容') {
        const required = fuzzy ? '值' : 'op'
        const grouped = condition && typeof condition === 'object' && !Array.isArray(condition) &&
          (!Object.hasOwn(condition, required) || typeof condition[required] === 'object' && !Array.isArray(condition[required]))
        check(!grouped, name + '：请去掉系统/内容分组，将词条直接填写在条件表中')
      }
      const canonical = Object.hasOwn(fields, rawKey) ? rawKey
        : Object.hasOwn(systemAliases, rawKey) ? systemAliases[rawKey] : undefined
      const system = canonical !== undefined
      const key = canonical ?? rawKey
      const type = system ? systemTypes[key] : undefined
      if (system) {
        check(!seen.has(key), at + '：同一系统字段只能使用一个名称')
        seen.add(key)
        check(type, at + '：此保留字段不支持搜索')
        check(!fuzzy || type !== 'text', at + '：此系统字段仅支持搜索范围')
      } else contentKey(key, at + '.键')

      if (!fuzzy && key === '创建时间') {
        const guidance = at + '：创建时间仅支持 in 区间列表'
        object(condition, guidance, ['in'])
        check(Array.isArray(condition.in) && condition.in.length > 0, guidance)
        return {key, system, op: 'intervals',
          intervals: Array.from(condition.in, (bounds, j) => interval(bounds, at + '.in[' + j + ']'))}
      }
      object(condition, at, fuzzy ? ['值', '权重'] : ['op', '值'])
      const {op, '权重': weight = 1, '值': raw} = condition
      if (fuzzy) check(Number.isFinite(weight) && weight > 0, at + '.权重')
      else {
        check((system ? ['eq', 'in'] : ['eq', 'in', 'range']).includes(op), at + '.op')
        check(Array.isArray(raw) === (op !== 'eq'), at + '.值')
        if (op === 'range') return {key, system, op, operands: interval(raw, at + '.值')}
      }
      const operands = values(raw, type === 'text' ? (value, location) => {
        check(typeof value === 'string' && value.trim(), location)
        if (key === '分区') {
          check(value !== '当前', at + '：旧分区当前已停用，请改用活跃')
          check(partitions.slice(0, 2).includes(value), location)
        }
        if (key === '启用状态') check(['待启用', '已启用'].includes(value), location)
        return {type: 'text', raw: value}
      } : parse, at + '.值')
      if (system) check(operands.every(v => v.type === type), at + '.值')
      return {key, system, op, weight, operands: fuzzy
        ? [...new Map(operands.map(value => [value.raw, value])).values()] : operands}
    })
  }
  const hard = conditions('搜索范围', false)
  const fuzzy = conditions('匹配词条', true)
  check(hard.length || fuzzy.length, '搜索范围/匹配词条：至少填写一个条件')
  return {partition, limit, hard, fuzzy}
}
function equal(a, b) {
  if (a.type !== b.type) return false
  if (a.type === 'time') return a.day === b.day && a.start === b.start
  if (a.type === 'path') return a.root === b.root && a.parts.length === b.parts.length &&
    a.parts.every((part, i) => part === b.parts[i])
  return a.raw === b.raw
}
export function scopeValues(row, key, parse) {
  let raw = row[fields[key]]
  if (raw == null) return []
  if (key === '创建时间') raw = 'time:' + new Date(raw).toISOString()
  if (key === '创建时工作目录') raw = 'path:' + raw.replaceAll('\\', '/')
  return [systemTypes[key] === 'text' ? {type: 'text', raw} : parse(raw, key)]
}
export function passes(row, conditions, parse) {
  return conditions.every(({key, system, op, operands, intervals}) => {
    if (op === 'intervals') return intervals.some(([lo, hi]) => row.created_at >= lo.start && row.created_at < hi.start)
    const members = system ? scopeValues(row, key, parse)
      : Object.hasOwn(row.content, key) ? values(row.content[key], parse, key) : []
    if (op !== 'range') return members.some(a => operands.some(b => equal(a, b)))
    const [lo, hi] = operands
    return members.some(a => a.type === 'time' && a.start < hi.start &&
      (a.day ? a.end > lo.start : a.start >= lo.start))
  })
}
function cosine(a, b) {
  if (!a || !b) return 0
  return Math.min(1, Math.max(0, a.reduce((sum, value, i) => sum + value * b[i], 0)))
}
export function similarity(a, b, tau) {
  if (a.type === 'text') return cosine(a.vector, b.vector)
  if (a.type === 'time') return 1 / (1 + Math.max(0, a.start - b.end, b.start - a.end) / tau)
  if (a.type === 'mem') return Number(equal(a, b))
  if (a.root !== b.root || !a.parts.length || !b.parts.length) return 0
  let common = 0
  while (common < Math.min(a.parts.length, b.parts.length) && a.parts[common] === b.parts[common]) common++
  return 2 * common / (a.parts.length + b.parts.length)
}
function matches(row, condition, operand, parse) {
  const members = condition.system
    ? scopeValues(row, condition.key, parse).map(value => ({value, key: condition.key}))
    : row.entries
  return members.filter(({value}) => value.type === operand.type &&
    (value.type !== 'text' || value.vector))
}
export function rank(rows, fuzzy, parse, config, trace) {
  const ids = new Set()
  for (const condition of fuzzy) {
    for (const operand of condition.operands) {
      const compared = []
      for (const row of rows) {
        const members = matches(row, condition, operand, parse)
        if (members.length) compared.push({id: row.id, score: members.reduce(
          (best, {value}) => Math.max(best, similarity(operand, value, config.tau)), 0)})
      }
      compared.sort((a, b) => b.score - a.score || idOrder(a, b))
      const selected = compared.slice(0, 50).filter(({score}, i) =>
        i < config.minimum || score >= config.thresholds[operand.type])
      for (const {id} of selected) ids.add(id)
      trace?.lanes.push({key: condition.key, system: condition.system, operand: operand.raw,
        threshold: config.thresholds[operand.type], compared, selected})
    }
  }
  function rerank(candidates, details) {
    const maxWeight = fuzzy.reduce((max, condition) => Math.max(max, condition.weight), 0)
    const weights = fuzzy.map(c => c.weight / maxWeight)
    const total = weights.reduce((a, b) => a + b, 0)
    return candidates.map(row => {
      const terms = fuzzy.map((condition, i) => {
        const operands = condition.operands.map(operand => {
          let best = {score: 0, missing: true}
          for (const member of matches(row, condition, operand, parse)) {
            const v = similarity(operand, member.value, config.tau)
            const k = member.key === condition.key ? 1 : cosine(condition.keyVector, member.keyVector)
            const score = v * (config.lambda + (1 - config.lambda) * k)
            if (best.missing || score > best.score) best = {score, v, k, key: member.key, matched: member.value.raw}
          }
          return {operand: operand.raw, ...best}
        })
        return {key: condition.key, weight: weights[i] / total, operands,
          score: operands.reduce((sum, term) => sum + term.score, 0) / operands.length}
      })
      const score = terms.reduce((sum, term) => sum + term.score * term.weight, 0)
      details?.push({id: row.id, score, terms})
      return {row, id: row.id, score}
    }).sort((a, b) => b.score - a.score || idOrder(a, b))
  }
  if (trace) {
    trace.union = [...ids]
    trace.fullRanking = rerank(rows).map(({id, score}) => ({id, score}))
  }
  return rerank(rows.filter(row => ids.has(row.id)), trace?.scores)
}
export function idOrder(a, b) {
  if (a.id.length !== b.id.length) return a.id.length - b.id.length
  return a.id < b.id ? -1 : Number(a.id !== b.id)
}
