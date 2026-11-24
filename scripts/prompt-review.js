import {writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {agentTools, definitions, renderError, renderMemory, systemPrinciples, templates} from '../src/agent.js'
import {StoreError} from '../src/store.js'
import {defaults, errors, InputError, parser} from '../src/validation.js'
import {query} from '../src/query.js'

const code = (value, type = 'text') => '\n```' + type + '\n' + value + '\n```\n'
export async function promptReview() {
  const example = {
    id: 'mem:1', created_at: Date.UTC(2026, 10, 21, 7, 5),
    status: '待启用', partition: '活跃', presentation: '普通', ready: true,
    source: {sessionId: 'synthetic-session', seq: 7}, cwd: 'F:/Synthetic',
    content: {'场景': '合成演练', '适用条件': '仅在沙盘内', '约定': ['使用蓝色卡片', '记录合成观察'], '引用': 'mem:8'},
  }
  const toolMap = row => Object.fromEntries(agentTools({
    create: async () => row, read: () => row, search: async () => ({results: []}),
  }).map(tool => [tool.name, tool.run]))
  const tool = toolMap(example)
  const active = {'分区': '活跃'}
  const id = {op: 'eq', '值': 'mem:1'}
  const searchErrors = agentTools({search: input => query(input, parser(defaults.zone), defaults)})
    .find(entry => entry.name === 'memory_search')
  const correctiveExamples = await Promise.all([
    {...active, '模糊条件': {}},
    {'分区': '当前'},
    {...active, '搜索范围': {'系统.记忆编号': id}},
    {...active, '搜索范围': {'系统': {'记忆编号': id}}},
    {...active, '搜索范围': {'记忆编号': id, id}},
    {...active, '搜索范围': {'原文位置': id}},
    {...active, '匹配词条': {'来源会话': {'值': '合成'}}},
    {...active, '搜索范围': {'创建时间': id}},
    active,
  ].map(input => searchErrors.run(input)))
  const variables = {
    created: 'id 为库内编号，status 为启用状态，readiness 为向量状态文案。',
    ready: '向量全部就绪时使用。', pending: '有待补算向量时使用。',
    empty: '搜索无候选时返回。',
    low: 'score 为三位小数的完整加权得分，低于库配置阈值时使用。',
    score: 'score 为三位小数的完整加权得分。范围查询省略得分行。',
    absent: '来源位置或工作目录缺失时填充。',
    error: 'message 为固定错误文案，location 为位置文案或空串。',
    location: 'location 为参数字段路径，开放键用序号表示。',
    reference: 'id 为调用方标为已在上下文中可见的编号。',
    source: 'source 为创建位置索引 JSON，含 sessionId 和 seq 或起止 seq。',
    heading: '完整记忆的固定数据标记。',
    contentLine: 'key 和 value 分别为词条名和值的 JSON，逐行连接。',
    management: 'status 为启用状态，partition 为分区，presentation 为呈现方式。',
    system: 'createdAt 为 ISO 时间，cwd 为 JSON 路径或缺省文案，readiness 为向量状态。',
    memory: 'heading、content、system、source 为对应子模板输出，id 为记忆编号，relevance 为可选换行和得分，management 为详情读取时才附带的管理行。',
  }
  return [
    '# JMem agent可见提示词审阅（待老大确认）',
    '# JMem agent 可见提示词审阅',
    '由 `npm run prompts` 从实现导出。示例仅使用合成数据。当前目录未接宿主，系统原则是供宿主装配的正式导出正文，工具描述与输出可通过库入口执行。关联整理、dreaming、常驻注入与反馈还没有实现，因此没有对应提示。',
    '## 系统原则\n\n来源 `src/agent.js#systemPrinciples`。供未来宿主装配系统提示时提供短行为原则。',
    code(systemPrinciples),
    '## 工具定义与全部参数\n\n来源 `src/agent.js#definitions`，导出入口 `agentTools`。宿主注册时使用。描述内动态拼接类型格式、保留键与受支持系统字段，以下为最终全文。',
    ...Object.entries(definitions).flatMap(([name, definition]) => ['### ' + name, code(JSON.stringify(definition, null, 2), 'json')]),
    '## 按需帮助\n\n来源 `src/agent.js#help`，触发 `memory_help({})`。动态拼接的字段与类型已展开。',
    code(await tool.memory_help({})),
    '## 错误全文与实际渲染\n\n来源 `src/validation.js#errors`，渲染入口 `src/agent.js#renderError`，工具捕获执行错误时调用。内部错误对象和原始请求不进入结果。',
    ...Object.entries(errors).flatMap(([name, message]) => [
      '### ' + name,
      code(message),
      code(renderError(name === 'INVALID' ? new InputError('内容[0].值[0]') : new StoreError(name))),
      ...(name === 'INVALID' ? [
        '搜索参数修正提示来自 `src/query.js#query`，由 `memory_search` 调用参数校验后渲染。动态位置中的数字表示条件或区间序号。',
        code(correctiveExamples.join('\n')),
      ] : []),
    ]),
    '## 状态与记忆模板\n\n来源 `src/agent.js#templates`，运行入口 `renderMemory`、`renderError` 及 `agentTools` 的创建和搜索处理器。搜索结果之间以两个换行连接。',
    ...Object.entries(templates).flatMap(([name, value]) => ['### ' + name, variables[name], code(value)]),
    '## 合成渲染示例',
    '### 创建与向量就绪', code(await tool.memory_create({'内容': example.content})),
    '### 创建与待补算', code(await toolMap({...example, ready: false}).memory_create({'内容': example.content})),
    '### 搜索为空', code(await tool.memory_search({'分区': '活跃', '搜索范围': {'场景': {op: 'eq', '值': '合成演练'}}})),
    '### 搜索结果与低相关', code(renderMemory({...example, score: 0.21875, low: true})),
    '### 已可见编号', code(renderMemory({id: example.id})),
    '### 按编号读取详情', code(await tool.memory_read({'记忆编号': example.id})),
    '### 缺失元数据与正常相关分', code(renderMemory({...example, cwd: null, source: null, score: 0.875})),
  ].join('\n\n').trimEnd() + '\n'
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  writeFileSync(new URL('../prompt-review.md', import.meta.url), await promptReview())
}
