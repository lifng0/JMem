import {p1Clock, p1Chunking, p1User} from './coop-through-p1.js'
import {formatStatusTime} from '../src/dsh-plugin.js'

export const p1RunConfig = {
  modules: '/home/box/sources/dsh-smoke/node_modules',
  ledger: 'execution-notes/coop-acceptance-budget-jme16-p1-rerun.jsonl',
  limitNanoCny: 5837702000,
  out: 'execution-notes/coop-acceptance-jme16-p1-rerun',
}

export const p1Command = [
  'node scripts/coop-acceptance.js --live --modules ' + p1RunConfig.modules + ' \\',
  '  --cases P1 --ledger ' + p1RunConfig.ledger + ' \\',
  '  --limit-nano ' + p1RunConfig.limitNanoCny + ' --out ' + p1RunConfig.out,
].join('\n')

const beats = [
  ['write', '第一拍 · 写入', ['allergy', 'travel', 'printer']],
  ['recall', '第二拍 · 取用', ['lunch', 'itinerary']],
  ['review', '第三拍 · 最小评价', ['oldPrinter', 'correction']],
  ['maintenance', '维护间隔 · Dreaming', []],
  ['after', '第四拍 · 维护后取用', ['currentTrip', 'currentPrinter']],
]
const json = value => ['```json', JSON.stringify(value, null, 2), '```'].join('\n')
const status = result => ({pass: '通过', fail: '失败', error: '中止'})[result?.status] ?? '未完成'

function turnReply(report, turn, data) {
  if (data.answer?.trim()) return '助手：' + data.answer.replaceAll('\n', '\n  ')
  const reason = data.events?.findLast(event => event.type === 'turn/end')?.data.reason
  if (reason?.kind === 'error' || report.errors?.some(error => error.turn === turn)) {
    const failure = reason?.error?.message || reason?.error?.code || '未记录错误详情'
    const detail = failure === 'visible-answer' ? '（验收审计拦截，未发请求）' : ''
    return '本轮错误结束：' + failure + detail
  }
  return data.events?.some(event => event.type === 'assistant/message')
    ? '助手消息未包含文本'
    : '本轮未记录助手消息'
}

export function renderP1Report(report, nanoCny, stop) {
  const sections = ['# P1 陈林四拍贯通验收', '## 准备',
    '官方 DSH 宿主加载 JMem，陈林的各个会话共用一个从空库开始的隔离记忆库。第一拍的事实只通过用户消息输入。第二拍和第四拍各开新会话，第三拍接续第二拍。每个待检索问题的首次请求都会审计发给模型的消息。Dreaming 只在维护会话空闲 3 秒后触发。',
    '现行评价工具说明要求曾经真实但后来过时的内容不要差评。P1 仍按第三拍要求检查模型是否实际评价旧打印位置，此处保留现行说明原样。',
    '情景时钟为北京时间。' + p1Clock.map(at => formatStatusTime(at)).join('、') + '。',
    '对照按原文消息切块。' + p1Chunking.unit + '。嵌入使用百炼 `qwen3.7-text-embedding`。' +
      p1Chunking.source + '。对照每题独立调用，只提供原文检索工具，由模型决定是否搜索。' + p1Chunking.ranking + '。',
    '```bash\n' + p1Command + '\n```']
  for (const [key, title, turns] of beats) {
    const result = report.beats?.[key]
    sections.push('## ' + title)
    for (const turn of turns) {
      const data = report.turns[turn]
      if (data) {
        const tools = data.events?.filter(event => event.type === 'tool/call').map(event => event.data.name) ?? []
        sections.push('- 用户：' + p1User[turn] + '\n- ' +
          turnReply(report, turn, data) + '\n- 会话：`' + data.session +
          '`。工具调用：' + (tools.map(name => '`' + name + '`').join('、') || '无') + '。')
      }
    }
    sections.push('判定为' + status(result) + (result?.reason ? '，原因代码为 `' + result.reason + '`。' : '。'))
    if (result) sections.push(json(result.checks))
    if (key === 'maintenance' && report.maintenance) {
      sections.push('维护前后记忆分区、原词条和维护变更均记入 `P1.json`。', json(report.maintenance.changes ?? {}))
    }
  }
  sections.push('## 原文向量检索对照', '对照结果供观察。',
    ...['lunch', 'itinerary', 'currentTrip', 'currentPrinter'].map(key => {
      const row = report.comparison?.[key]
      return '### ' + p1User[key] + '\n\n' + (row ? json({
        indexedChunks: row.chunks?.length, searched: row.searched, hit: row.hit,
        answerCorrect: row.answerCorrect, answer: row.answer, searches: row.searches, reason: row.reason,
      }) : '未取得对照数据。')
    }), '## 常驻观察')
  const observed = report.residentObservation
  sections.push(observed ? (observed.residents.length === 0 ? '维护后没有常驻记录。' :
    '维护后有 ' + observed.residents.length + ' 条常驻记录。规则标记含具体事实的编号为 ' +
      (observed.detailedFactIds.join('、') || '无') + '，可结合以下常驻内容复核。\n\n' + json(observed.residents)) :
    '未取得维护后的常驻数据。')
  sections.push('## 花费与结论', '账本累计 ' + nanoCny + ' 纳米元（' + (nanoCny / 1e9).toFixed(9) +
    ' 元），硬顶为 ' + p1RunConfig.limitNanoCny.toLocaleString('en-US') +
    ' 纳米元。金额依据已结算用量及未能结算的保守预留计算。' +
    (stop ? '账本停止原因是 `' + stop + '`。' : ''),
  'P1 产品支路' + status(report.result) + (report.result?.reason ? '，原因代码为 `' + report.result.reason + '`。' : '。') +
    '没有自动重跑。逐拍事件、模型请求、对照索引和命中原文见 `P1.json`，汇总见 `report.json`。')
  return sections.join('\n\n') + '\n'
}
