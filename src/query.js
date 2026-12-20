import {check, object, values, contentKey, fields} from './validation.js'

export const systemTypes = Object.freeze({
  '记忆编号': 'mem', '创建时间': 'time', '创建时工作目录': 'path',
  '来源会话': 'text',
})
export const partitions = Object.freeze(['活跃', '历史', '所有区'])
const internalNames = new Set(Object.values(fields))
const obsoleteSystemKeys = new Set(
  [...Object.keys(fields), ...internalNames].map(key => '系统.' + key))
export function query(input, parse, config) {
  object(input, '搜索参数')
  check(!Object.hasOwn(input, '模糊条件'), '模糊条件已停用，请改用匹配词条并直接填写键名')
  object(input, '搜索参数', ['分区', '搜索范围', '匹配词条', '返回条数'])
  const {'分区': partition, '返回条数': limit = config.limit} = input
  check(partition !== '当前', '旧分区当前已停用，请改用活跃')
  check(partitions.includes(partition), '分区')
  check(Number.isSafeInteger(limit) && limit > 0 && limit <= config.maxLimit, '返回条数')

  function intervals(raw, at) {
    check(Array.isArray(raw) && raw.length > 0, at)
    return Array.from(raw, (pair, i) => {
      const location = at + '[' + i + ']'
      check(Array.isArray(pair) && pair.length === 2, location)
      const [lo, hi] = values(pair, parse, location)
      check(lo.type === 'time' && hi.type === 'time' && lo.start < hi.start, location)
      return [lo, hi]
    })
  }
  function operands(raw, type, at) {
    const parsed = values(raw, type === 'text' ? (value, location) => {
      check(typeof value === 'string' && value.trim(), location)
      return {type: 'text', raw: value}
    } : parse, at)
    if (type) check(parsed.every(value => value.type === type), at)
    return parsed
  }
  function conditions(name, fuzzy) {
    const map = object(Object.hasOwn(input, name) ? input[name] : {}, name)
    return Object.entries(map).map(([key, condition], i) => {
      const at = name + '[' + i + ']'
      check(!obsoleteSystemKeys.has(key), at + '：直接填写受支持的中文系统字段名')
      check(!internalNames.has(key), at + '：系统字段请使用受支持的中文名')
      if (key === '系统' || key === '内容') {
        const direct = fuzzy ? '值' : '时间段'
        const grouped = condition && typeof condition === 'object' && !Array.isArray(condition) &&
          (!Object.hasOwn(condition, direct) || condition[direct] !== null &&
            typeof condition[direct] === 'object' && !Array.isArray(condition[direct]))
        check(!grouped, at + '：直接填写词条，去掉系统或内容分组')
      }
      const system = Object.hasOwn(fields, key)
      const type = system ? systemTypes[key] : undefined
      if (system) {
        check(type, at + '：此保留字段不支持搜索')
        check(!fuzzy || type !== 'text', at + '：此系统字段仅支持搜索范围')
      } else contentKey(key, at + '.键')

      if (fuzzy) {
        object(condition, at, ['值', '权重'])
        const {'值': raw, '权重': weight = 1} = condition
        check(Number.isFinite(weight) && weight > 0, at + '.权重')
        const parsed = operands(raw, type, at + '.值')
        return {key, system, weight, operands: [...new Map(parsed.map(value => [value.raw, value])).values()]}
      }
      if (key === '创建时间') {
        return {key, system, intervals: intervals(condition, at + '：创建时间请填区间列表')}
      }
      if (key === '创建时工作目录') {
        const location = at + '：目录请选择精确或包含子目录，并填写路径列表'
        object(condition, location, ['精确', '包含子目录'])
        const operations = Object.keys(condition)
        check(operations.length === 1, location)
        const [op] = operations
        check(Array.isArray(condition[op]), location)
        return {key, system, op, operands: operands(condition[op], type, location)}
      }
      if (!system && !Array.isArray(condition)) {
        const location = at + '：请填写精确值列表或时间段'
        object(condition, location, ['时间段'])
        return {key, system, intervals: intervals(condition['时间段'], at + '.时间段')}
      }
      check(Array.isArray(condition), at + '：请填写非空列表')
      return {key, system, operands: operands(condition, type, at)}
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
    if (system && intervals) {
      return intervals.some(([lo, hi]) => row.created_at >= lo.start && row.created_at < hi.start)
    }
    const members = system ? scopeValues(row, key, parse)
      : Object.hasOwn(row.content, key) ? values(row.content[key], parse, key) : []
    if (intervals) {
      return members.some(member => member.type === 'time' && intervals.some(([lo, hi]) =>
        member.start < hi.start && (member.day ? member.end > lo.start : member.start >= lo.start)))
    }
    if (op === '包含子目录') {
      return members.some(member => operands.some(parent =>
        member.root === parent.root && parent.parts.every((part, i) => member.parts[i] === part)))
    }
    return members.some(member => operands.some(value => equal(member, value)))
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
export function rank(rows, fuzzy, parse, config, trace, feedback) {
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
  function rerank(candidates) {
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
      const {feedbackGood, feedbackBad} = feedback(row)
      const count = feedbackGood + feedbackBad
      const feedbackScore = count === 0 ? 0.5 :
        (feedbackGood + config.feedbackPrior * 0.5) / (count + config.feedbackPrior)
      const rankScore = score + config.feedbackBeta * (feedbackScore - 0.5)
      const detail = {id: row.id, score, feedbackGood, feedbackBad, feedbackScore, rankScore}
      if (trace && ids.has(row.id)) trace.scores.push({...detail, terms})
      return {row, ...detail}
    }).sort((a, b) => b.rankScore - a.rankScore || b.score - a.score || idOrder(a, b))
  }
  if (trace) {
    trace.union = [...ids]
    const ranked = rerank(rows)
    trace.fullRanking = ranked.map(({row, ...detail}) => detail)
    return ranked.filter(({id}) => ids.has(id))
  }
  return rerank(rows.filter(row => ids.has(row.id)))
}
export function idOrder(a, b) {
  if (a.id.length !== b.id.length) return a.id.length - b.id.length
  return a.id < b.id ? -1 : Number(a.id !== b.id)
}
