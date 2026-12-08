export const fields = Object.freeze({
  '记忆编号': 'id', '创建时间': 'created_at', '最近维护时间': 'last_maintained_at', '原文位置': 'source',
  '来源会话': 'session_id', '创建时工作目录': 'cwd', '启用状态': 'status',
  '分区': 'partition', '呈现方式': 'presentation', '好评率': 'approval_rate',
})
const reserved = new Set([...Object.keys(fields), ...Object.values(fields)])
export const defaults = Object.freeze({
  lambda: 0.7, minimum: 5, thresholds: Object.freeze({text: 0, time: 0, path: 0, mem: 0}),
  tau: 7 * 86400000, zone: 'Asia/Shanghai', limit: 5, maxLimit: 20, low: 0.3,
  rangeOrder: 'newest',
})
export const errors = Object.freeze({
  INVALID: '参数无效，请检查所标位置及工具说明。',
  NOT_FOUND: '该编号在当前记忆库中不存在。',
  EMBEDDING: '查询向量不可用。请稍后重试，或使用硬范围及专用类型查询。',
  MODEL: '向量配置与记忆库不一致，需要维护端重算或重新打开。',
  STORAGE: '记忆库操作失败，请联系维护端核对保存状态。',
})
export class InputError extends Error {
  constructor(location) {
    super(errors.INVALID)
    this.location = location
  }
}
export function check(ok, location) {
  if (!ok) throw new InputError(location)
}
export function object(value, location, allowed) {
  check(value !== null && typeof value === 'object' && [null, Object.prototype].includes(Object.getPrototypeOf(value)), location)
  if (allowed) check(Object.keys(value).every(key => allowed.includes(key)), location)
  return value
}
export function string(value, location) {
  check(typeof value === 'string' && value.trim().length > 0, location)
  return value
}
export function contentKey(key, location) {
  string(key, location)
  check(!reserved.has(key), location)
}
const instant = /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)(?![\s\S])/
const datePattern = /^\d{4}-\d\d-\d\d(?![\s\S])/
function midnight(date, format) {
  // Locate the first millisecond of the local calendar date, including DST days.
  let lo = Date.parse(date) - 2 * 86400000
  let hi = Date.parse(date) + 2 * 86400000
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    const [, year, month, day] = format.format(mid).match(/^(\d+)-(\d+)-(\d+)$/)
    const local = [year.padStart(4, '0'), month, day].join('-')
    if (local < date) lo = mid + 1
    else hi = mid
  }
  return lo
}
export function parser(zone) {
  const format = new Intl.DateTimeFormat('sv-SE', {timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit'})
  return (raw, location) => {
    string(raw, location)
    if (raw.startsWith('mem:')) {
      check(/^mem:[1-9]\d*(?![\s\S])/.test(raw) && BigInt(raw.slice(4)) <= 9223372036854775807n, location)
      return {type: 'mem', raw}
    }
    if (raw.startsWith('path:')) {
      const path = raw.slice(5)
      check(/^(?:[A-Za-z]:)?\//.test(path) && !/[\\\x00-\x1f]/.test(path), location)
      const root = path.startsWith('/') ? '/' : path.slice(0, 2)
      return {type: 'path', raw, root, parts: path.replace(/^\/+|\/+$/g, '').split('/').filter((part, index) => part || index > 0)}
    }
    if (raw.startsWith('time:')) {
      const value = raw.slice(5)
      const day = datePattern.test(value)
      const date = day ? value : instant.exec(value)?.[1]
      check(date && date >= '0002-01-01' && date < '9999-12-31' &&
        new Date(Date.parse(date)).toJSON()?.slice(0, 10) === date, location)
      if (!day) return {type: 'time', raw, start: Date.parse(value), end: Date.parse(value), day}
      const start = midnight(date, format)
      const end = midnight(new Date(Date.parse(date) + 86400000).toISOString().slice(0, 10), format)
      check(start < end, location)
      return {type: 'time', raw, start, end, day}
    }
    check(!/^(?:date|text):/.test(raw), location)
    return {type: 'text', raw}
  }
}
export function metadata(input, parse) {
  object(input, '创建元数据', ['source', 'cwd'])
  let {source = null, cwd = null} = input
  if (cwd !== null) {
    string(cwd, '创建时工作目录')
    parse('path:' + cwd.replaceAll('\\', '/'), '创建时工作目录')
  }
  if (source !== null) {
    object(source, '原文位置', ['sessionId', 'seq', 'startSeq', 'endSeq'])
    string(source.sessionId, '原文位置.sessionId')
    const valid = seq => Number.isSafeInteger(seq) && seq >= 0
    check(Object.hasOwn(source, 'seq')
      ? valid(source.seq) && Object.keys(source).length === 2
      : valid(source.startSeq) && valid(source.endSeq) && source.startSeq <= source.endSeq, '原文位置.seq')
  }
  return {source, cwd}
}
export function values(value, parse, location) {
  const list = Array.isArray(value) ? value : [value]
  check(list.length > 0, location)
  return Array.from(list, (item, i) => parse(item, location + '[' + i + ']'))
}
export function content(input, parse) {
  object(input, '内容')
  check(Object.keys(input).length > 0, '内容')
  for (const [i, [key, value]] of Object.entries(input).entries()) {
    const location = '内容[' + i + ']'
    contentKey(key, location + '.键')
    values(value, parse, location + '.值')
  }
  return JSON.parse(JSON.stringify(input))
}
