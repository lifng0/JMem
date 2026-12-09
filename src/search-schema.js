import {partitions} from './query.js'

export const searchExample = {
  '分区': '活跃',
  '搜索范围': {
    '来源会话': ['synthetic-a', 'synthetic-b', 'synthetic-c'],
    '创建时间': [['time:2026-11-01', 'time:2026-12-01']],
    '创建时工作目录': {'包含子目录': ['path:F:/Github/JMem']},
  },
  '匹配词条': {
    '场景': {'值': '项目讨论'},
    '沟通偏好': {'值': '先给判断再讲取舍', '权重': 2},
  },
  '返回条数': 5,
}
const object = (properties, required = []) => ({type: 'object', properties, required, additionalProperties: false})
const string = {type: 'string', pattern: '\\S'}
const mem = {...string, pattern: '^mem:[1-9][0-9]*$'}
const time = {...string, pattern: '^time:'}
const path = {...string, pattern: '^path:(?:[A-Za-z]:)?/'}
const list = items => ({type: 'array', minItems: 1, items})
const example = (description, value) => description + '\n例：' + JSON.stringify(value)
const on = 'time:2026-11-01'
const until = 'time:2026-11-02'
const folder = 'path:F:/Github/JMem'
const interval = {
  ...list({...time, description: example('填写查询端点，日期按库时区当日开始，具体时刻须带时区。', on)}),
  minItems: 2, maxItems: 2,
  description: example('用完整的双端点限制时间，先填下界，再填更晚的上界。含下界、不含上界。', [on, until]),
}
const intervals = list(interval)
const directories = {anyOf: ['精确', '包含子目录'].map(op => object({
  [op]: {...list(path), description: example(op === '精确'
    ? '筛选工作目录完全相同的记录。填写绝对路径列表，任一项命中即可。'
    : '筛选目录自身及其后代。填绝对路径列表，按路径根和完整组件比较，任一项命中即可。', [folder])},
}, [op]))}
const match = (value, description, sample) => ({
  ...object({
    '值': {anyOf: [value, list(value)], description: example('用于比较的值，可写单个或列表。列表中不同的查询原值各自取最佳再平均，可复用同一已存值。', sample)},
    '权重': {type: 'number', exclusiveMinimum: 0, description: example('可选。用有限正数表示相对重要性，默认 1。', 2)},
  }, ['值']),
  description: example(description + ' 每条填值，可加权重。', {'值': sample}),
})
export const matchingGuide = '匹配用于相似查找和排序。每个词条填 {值,权重?}，如 {"场景":{"值":"项目讨论"}}。普通文本按键和值的相似程度比较，不要求文字完全相同。专用类型各按其规则比较。系统编号、创建时间、目录只比较对应字段。值可单个或列表。完全相同的查询原值先去重，再逐值取最佳匹配后平均，可复用同一已存值，无需全部命中。重复填值不会增加重要性，需要调整重要性时用权重。跨类型不匹配，缺失计零，额外内容不扣分。权重为有限正数，默认 1。相关分不是概率。'
export const partitionGuide = '每次搜索都要指定分区。默认先搜活跃，现行记忆更容易排进结果，但搜不到历史区。活跃不够，或要查旧过程、旧版或依据时，再查历史。所有区覆盖更全，但候选更多、更慢，旧记录可能把现行记忆挤出结果。不要因为不确定就选所有区。'
const conditions = (properties, additionalProperties, description) => ({
  type: 'object', description, properties, propertyNames: string, additionalProperties,
})
export function searchParameters(types) {
  return {
    ...object({
      '分区': {type: 'string', enum: partitions,
        description: '活跃优先检索，可含多版本、冲突和未核验信息。分区不保证为真或最终结论。历史保留有追溯价值的旧过程，仍可检索。历史不代表错误或无用。不按创建早晚机械分区，也不按最新创建覆盖事实。' + partitionGuide + '例："活跃"。'},
      '搜索范围': conditions({
        '记忆编号': {...list(mem), description: example('检索时按稳定编号做硬过滤。填写编号列表，单项也用列表。此字段不能代替按编号读取。已知编号、只取这一条时用 memory_read。', ['mem:1'])},
        '来源会话': {...list(string), description: example('按已知会话标识限制来源。填写非空文本列表，单项也用列表。', ['synthetic-a'])},
        '创建时间': {...intervals, description: example('按写入时间筛选。直接填双端点区间列表，多段任选。', [[on, until]])},
        '创建时工作目录': {...directories, description: example('按写入来源目录筛选，精确或包含子目录二选一。后者也含目录自身。', {'包含子目录': [folder]})},
      }, {
        description: example('用开放键筛内容。填精确值列表，按类型相等；也可填时间段对象，日期级内容与区间相交即命中。', ['项目讨论']),
        anyOf: [list(string), object({'时间段': {
          ...intervals, description: example('按事件等内容时间筛选，填写双端点区间列表，多段任选。', [[on, until]]),
        }}, ['时间段'])],
      }, example('可选，直接按键填写，未填不限，已填字段同时满足。硬筛不计分。同字段列表或多区间任一项命中即可，单项也用列表。只填范围时默认按写入时间从新到旧，同时间按编号升序；库可配置从旧到新。', {'记忆编号': ['mem:1']})),
      '匹配词条': conditions({
        '记忆编号': match(mem, '比较记忆编号身份，同一个编号才匹配。', 'mem:1'),
        '创建时间': match(time, '按写入时间的距离比较。填写日期或带时区的时刻。', on),
        '创建时工作目录': match(path, '按路径根和共同组件比较结构接近程度。填写绝对路径。', folder),
      }, match(string, '按开放内容词条查找。普通文本按键和值的相似程度比较，不要求文字完全相同。键名按实际含义自选。', '项目讨论'),
      example('可选。直接按键填写。' + matchingGuide, {'场景': {'值': '项目讨论'}})),
      '返回条数': {type: 'integer', minimum: 1, description: example('限制返回记录数，填正整数。省略使用库默认条数，须在配置上限内。', 5)},
    }, ['分区']),
    description: example(types + '填分区，范围或匹配至少填一条。开放内容键按实际含义自选，系统条件使用列出的中文字段。运行时校验日期、区间和保留名。以下示例均为合成演示。', {'分区': '活跃', '搜索范围': {'记忆编号': ['mem:1']}}),
    anyOf: ['搜索范围', '匹配词条'].map(name => ({required: [name], properties: {[name]: {minProperties: 1}}})),
  }
}
