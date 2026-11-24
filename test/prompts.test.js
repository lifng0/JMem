import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {promptReview} from '../scripts/prompt-review.js'
import {agentTools, definitions, systemPrinciples, templates} from '../src/agent.js'
const baseline = JSON.parse(readFileSync(new URL('./fixtures/t153-prompt-baseline.json', import.meta.url), 'utf8'))

test('提示词审阅全文与导出一致', async () => {
  assert.equal(readFileSync(new URL('../prompt-review.md', import.meta.url), 'utf8'), await promptReview())
})

test('创建 one-shot 只在工具顶层描述和帮助中各出现一次', async () => {
  const tools = agentTools()
  const create = tools.find(tool => tool.name === 'memory_create')
  const help = await tools.find(tool => tool.name === 'memory_help').run({})
  const original = '讨论项目方案时，先告诉我推荐哪个，再解释取舍；闲聊不用这么正式。'
  const payload = '{"内容":{"场景":"项目方案讨论","沟通偏好":"先给推荐方案，再解释取舍","适用边界":"不要求闲聊也采用这种正式结构"}}'
  for (const part of [original, payload]) {
    assert.equal(create.description.split(part).length - 1, 1)
    assert.equal(help.split(part).length - 1, 1)
    assert.ok(!JSON.stringify(create.parameters).includes(JSON.stringify(part).slice(1, -1)))
  }
  const example = create.description.slice(create.description.indexOf('创建示例'))
  assert.ok(help.includes(example))
  assert.match(example, /仅用于说明，未真实写入/u)
  assert.match(example, /示例键名仅供参考.*无需套用固定模板/u)
})

test('创建顶层说明、内容 schema 与帮助共享拆分原则及保留键说明', async () => {
  const tools = agentTools()
  const create = tools.find(tool => tool.name === 'memory_create')
  const help = await tools.find(tool => tool.name === 'memory_help').run({})
  const lines = help.split('\n')
  const writer = lines.find(line => line.startsWith('宽松、忠实地记录'))
  const reserved = lines.find(line => line.startsWith('保留键由系统'))
  assert.ok(writer && reserved)
  assert.equal(create.parameters.properties['内容'].description, writer + reserved)
  assert.ok(create.description.includes(writer) && create.description.includes(reserved))
  for (const phrase of [
    '经历、印象、推测和分歧', '开放词条', '推荐词仅供参考', '比较词条的键和值',
    '场景、环境、适用条件和具体信息分别表达', '匹配并判断是否适用', '条件与结论的对应关系',
    '可独立理解', '不可分割的语义、硬凑字段或补写未知信息',
  ]) assert.ok(writer.includes(phrase), phrase)
  for (const phrase of [
    '系统自动生成或维护', '无需自行填写', '为避免混淆，内容区不能重复定义',
    '创建时间是记忆的写入时间', '事件发生时间请另写在内容区', '好评率尚未实现，当前没有好评率信息',
  ]) assert.ok(reserved.includes(phrase), phrase)
})

test('创建格式指引与帮助一致，短示例紧跟指引且不进入参数 schema', async () => {
  const tools = agentTools()
  const create = tools.find(tool => tool.name === 'memory_create')
  const help = await tools.find(tool => tool.name === 'memory_help').run({})
  const format = help.split('\n').find(line => line.startsWith('键名用'))
  assert.ok(format)
  for (const phrase of [
    '表达含义的普通文本', '不写 time:、path:、mem:', '普通文本直接写',
    '仅用于整个值', '每个值只用一种格式', '不要在普通句子中嵌入特殊格式',
    '不要在特殊值后附注', 'time:2026-11-21', 'time:2026-11-21T15:05:00+08:00（必须带时区）',
    '绝对路径用 path:F:/Github/JMem，以 / 分隔', 'mem:1 这样的正整数编号',
    '每个成员分别遵守', '不会从普通文本中自动提取自然时间', '需要专用匹配时',
    '有意义、关联明确', '保留条件与结论的对应关系', '不拆散不可分割的语义', '不补写未知信息',
  ]) assert.ok(format.includes(phrase), phrase)
  const original = '11月21日修改了 F:/Github/JMem 的代码。'
  const payload = '{"操作":"修改项目代码","发生时间":"time:2026-11-21","项目路径":"path:F:/Github/JMem"}'
  const example = '格式示例（仅用于说明，未真实写入）。原话：“' + original +
    '”（已知年份2026年）\n对应词条：' + payload + '\n按实际信息选择键名。'
  for (const description of [create.description, help]) {
    assert.ok(description.includes(format + '\n' + example))
    assert.equal(description.split(example).length - 1, 1)
  }
  const schema = JSON.stringify(create.parameters)
  assert.ok(!schema.includes(original))
  assert.ok(!schema.includes(JSON.stringify(payload).slice(1, -1)))
  const value = create.parameters.properties['内容'].additionalProperties
  assert.ok(format.includes(value.description))
  const {description, ...shape} = value
  assert.deepEqual(shape, {anyOf: baseline.preservedTools.memory_create.parameters.properties['内容'].additionalProperties.anyOf})
})

test('JME-1 保留创建、读取、帮助工具定义与系统原则及模板', () => {
  const {memory_search, ...preservedTools} = definitions
  const search = memory_search.parameters.properties
  for (const phrase of ['多版本、冲突和未核验信息', '分区不保证为真或最终结论',
    '历史不代表错误或无用', '不按创建早晚机械分区，也不按最新创建覆盖事实']) {
    assert.ok(search['分区'].description.includes(phrase), phrase)
  }
  assert.match(search['搜索范围'].description, /^可选，各字段未填不限，已填条件全部同时满足。/u)
  assert.match(search['匹配词条'].description, /^可选。/u)
  assert.deepEqual(preservedTools, baseline.preservedTools)
  assert.equal(systemPrinciples, baseline.systemPrinciples)
  assert.deepEqual(templates, baseline.templates)
})

test('完整审阅标题沿用镜像顺序，搜索纠错留在 INVALID 节内', async () => {
  const review = await promptReview()
  const headings = readFileSync(new URL('./fixtures/jme1-prompt-headings.txt', import.meta.url), 'utf8').trimEnd().split(/\r?\n/u)
  assert.deepEqual(review.match(/^#{1,6} .+$/gmu), headings)
  const invalid = review.slice(review.indexOf('### INVALID'), review.indexOf('### NOT_FOUND'))
  assert.equal(invalid.match(/^```text$/gmu)?.length, 3)
  for (const phrase of ['改用匹配词条', '改用活跃', '请去掉系统.前缀', '请去掉系统/内容分组',
    '同一系统字段只能使用一个名称', '此保留字段不支持搜索', '此系统字段仅支持搜索范围',
    '创建时间仅支持 in 区间列表', '至少填写一个条件']) assert.ok(invalid.includes(phrase), phrase)
})
