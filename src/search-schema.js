import {fields} from './validation.js'
import {obsoleteSystemKeys, partitions, systemTypes} from './query.js'

export const searchExample = {
  '分区': '活跃',
  '搜索范围': {'创建时间': {in: [['time:2026-11-01', 'time:2026-12-01']]}},
  '匹配词条': {
    '场景': {'值': '项目讨论'},
    '沟通偏好': {'值': '先给判断再讲取舍', '权重': 2},
    '创建时工作目录': {'值': 'path:F:/Github/JMem'},
  },
  '返回条数': 5,
}
const object = (properties, required = []) => ({type: 'object', properties, required, additionalProperties: false})
const string = {type: 'string', minLength: 1, pattern: '\\S'}
const typed = {
  text: string, mem: {...string, pattern: '^mem:[1-9][0-9]*$'},
  time: {...string, pattern: '^time:'}, path: {...string, pattern: '^path:(?:[A-Za-z]:)?/'},
}
const list = items => ({type: 'array', minItems: 1, items})
const pair = items => ({...list(items), minItems: 2, maxItems: 2})
function hard(value, open = false) {
  const operations = [
    ['eq', value], ['in', list(value)], ...(open ? [['range', pair(typed.time)]] : []),
  ]
  return {anyOf: operations.map(([op, operand]) =>
    object({op: {const: op}, '值': operand}, ['op', '值']))}
}
const match = value => object({
  '值': {anyOf: [value, list(value)]}, '权重': {type: 'number', exclusiveMinimum: 0},
}, ['值'])
const fieldDescriptions = {
  '记忆编号': '稳定编号（mem）',
  '创建时间': '记忆写入时间（time）',
  '创建时工作目录': '创建来源目录（path）',
  '来源会话': '来源会话标识（文本）',
  '启用状态': '记忆启用状态（文本）',
  '分区': '存储分区（文本），与外层分区取交集',
  '呈现方式': '管理呈现方式（文本）',
}
function conditions(fuzzy, description) {
  const properties = {}
  const aliasExclusions = []
  for (const [key, alias] of Object.entries(fields)) {
    const type = Object.hasOwn(systemTypes, key) ? systemTypes[key] : undefined
    let field = false
    if (type && (!fuzzy || type !== 'text')) {
      const value = key === '分区' ? {...string, enum: partitions.slice(0, 2)}
        : key === '启用状态' ? {...string, enum: ['待启用', '已启用']} : typed[type]
      const intervals = !fuzzy && key === '创建时间'
      const schema = fuzzy ? match(value) : intervals
        ? object({in: list(pair(typed.time))}, ['in']) : hard(value)
      field = {...schema, description: fieldDescriptions[key] +
        (intervals ? '，仅 in 区间列表。' : fuzzy ? '，支持匹配。' : '，eq/in。')}
    }
    properties[key] = field
    properties[alias] = field === false ? false : {...field, description: key + '的别名。' + field.description}
    if (field !== false) aliasExclusions.push({not: {required: [key, alias]}})
  }
  return {
    type: 'object', description, properties,
    propertyNames: {...string, not: {enum: obsoleteSystemKeys}},
    allOf: aliasExclusions, additionalProperties: fuzzy ? match(string) : hard(string, true),
  }
}
export function searchParameters(types) {
  return {
    ...object({
      '分区': {type: 'string', enum: partitions,
        description: '活跃优先检索，可含近期记录、上层指引、多版本、冲突和未核验信息。分区不保证为真或最终结论。历史保留有追溯价值的旧决策、过程及经历，仍可检索。历史不代表错误或无用。不按创建早晚机械分区，也不按最新创建覆盖事实。需兼顾或不确定时选所有区。'},
      '搜索范围': conditions(false,
        '可选，各字段未填不限，已填条件全部同时满足。直接按键填写。eq 精确单值，in 任一成员，range 仅内容时间且含下界、不含上界。系统创建时间用 in 列出一个或多个递增的双端点区间，各段左闭右开，满足任一段即可。'),
      '匹配词条': conditions(true, '可选。直接按键填写。每条填值，可填正数权重，默认 1。列表各成员独立匹配后平均。'),
      '返回条数': {type: 'integer', minimum: 1, description: '省略使用库配置默认条数，须在库配置上限内。'},
    }, ['分区']),
    description: types + '搜索范围与匹配词条至少填一个有效条件。系统字段可用中文名或其内部别名，每个条件表内仅选其一。原文位置与好评率不支持搜索。已知系统字段拒绝旧的系统.前缀，未知后缀仍按普通内容键处理。',
    anyOf: ['搜索范围', '匹配词条'].map(name => ({required: [name], properties: {[name]: {minProperties: 1}}})),
  }
}
