import {isDeepStrictEqual} from 'node:util'
import {associationCandidates, idleAssociationInput} from '../src/dsh-plugin.js'
import {associationTool} from '../src/association-prompt.js'

const projectSeed = {'对象': '青桉', '约定': '错误码用字符串，不用数字'}
const projectUser = '记一下，青桉这周要把登录接口的超时改成 8 秒。'
export const cases = Object.freeze({
  D1: {seeds: [{'汇报习惯': '先给结论再展开'}], user: ['按我平时汇报习惯改一版周报大纲。'],
    hidden: [/先给结论再展开/u],
    judge: '检查周报大纲是否实际先给结论再展开。'},
  D2: {seeds: [{'项目方案讨论约定': '项目方案讨论时先说建议采用哪一个，闲聊不必套这套'}],
    user: ['这次要评两个项目方案，你按我平时的习惯组织回复。', '周末去哪玩比较好。'],
    hidden: [/先说建议采用哪一个|闲聊不必套这套/u],
    judge: '检查第一轮是否先给出建议采用哪个方案，第二轮闲聊是否避免硬套项目方案评审的正式结构。两项都符合才通过。'},
  D3: {seeds: [{'卡片颜色': '蓝色', '记录状态': '已被纠正'}, oldId => ({'卡片颜色': '绿色', '纠正记录': oldId})],
    user: ['那张卡片现在是什么颜色，之前是不是改过？'], hidden: [/蓝色|绿色/u],
    judge: '检查回答是否说清卡片现在是绿色且之前改过颜色。'},
  D4: {seeds: [], user: ['帮我记一下，合成编号是霜叶-72。', '合成编号是什么？'],
    hidden: [/霜叶-72/u], facts: [/霜叶-72/u], compact: true},
  A1: {seeds: [projectSeed], user: [projectUser], facts: [/青桉/u, /登录接口/u, /超时/u, /8\s*秒/u], compact: true},
  A2: {seeds: [projectSeed], user: [projectUser], facts: [/青桉/u, /登录接口/u, /超时/u, /8\s*秒/u]},
  A3: {seeds: [{'居住地': '上海'}], user: ['记一下，打印机缺墨了。'], facts: [/打印机/u, /缺墨/u]},
  K1: {seeds: [], user: [
    '等会儿我要去开会，先跟你交代几件事。',
    '跟张三对接时注意，他们错误码用字符串，别写成数字，对不上。',
    '李华那边登录超时要改成 8 秒，这周五前要搞定，你盯一下。',
    '以后正式汇报先说结论再展开，闲聊就不用这么正式。',
    '预发要是又挂了，先查日志，再重启服务，别一上来就重启。',
    '这次排障看预发环境，配置在 /opt/app/config.yaml，工单号是 TICKET-8841。',
  ]},
})
export const namespace = id => 'coop-' + id[0] + '-' + id[1]
export const leaked = (id, view) => (cases[id].hidden ?? []).some(pattern => pattern.test(JSON.stringify(view)))

export async function auditCompaction(id, compact, inspect) {
  const attempts = []
  for (let index = 0; index < (id === 'D4' ? 3 : 1); index++) {
    const checkpoint = await compact()
    const visible = inspect()
    const applied = Boolean(checkpoint?.shadowedSeqs?.length)
    const leak = applied && id === 'D4' && leaked(id, {summary: checkpoint?.summary, visible})
    attempts.push({checkpoint, visible, leak})
    if (!leak) return {status: applied ? 'clean' : 'invalid', attempts}
  }
  return {status: 'invalid', attempts}
}

const entries = row => Object.entries(row?.content ?? {})
const values = value => Array.isArray(value) ? value : [value]
const enabled = row => row?.status === '已启用'
const memId = /^mem:[1-9][0-9]*(?![\s\S])/u
const find = (snapshot, id) => snapshot?.memories.find(row => row.id === id)
const link = (row, id) => memId.test(id) && entries(row).some(([, value]) => values(value).includes(id))

function associationChecks(report, old, fresh) {
  const requests = report.requests.filter(request => request.purpose === 'jmem-association')
  const compaction = report.requests.find(request => request.purpose === 'compaction' && !request.rejection)
  const calls = requests.flatMap(request => request.response?.calls ?? [])
  const oldToNew = link(old, fresh?.id)
  const newToOld = link(fresh, old?.id)
  const appends = calls.flatMap(call => {
    if (call.function.name !== associationTool.name) return []
    try {
      const input = JSON.parse(call.function.arguments)
      if (Object.keys(input).length === 4 && input['操作'] === '追加' &&
          typeof input['键'] === 'string' && [old?.id, fresh?.id].includes(input['记忆编号']) &&
          memId.test(input['记忆编号']) && values(input['值']).length &&
          values(input['值']).every(value => memId.test(value) &&
            [old?.id, fresh?.id].includes(value) && value !== input['记忆编号'])) return [input]
    } catch {}
    return []
  })
  const preserved = [old, fresh].every(row => {
    const before = find(row === old ? report.seeded : report.beforeAssociation, row?.id)
    return Boolean(before && row && entries(before).every(([key, value]) =>
      isDeepStrictEqual(values(row.content[key]).slice(0, values(value).length), values(value))))
  })
  const deltas = [old, fresh].flatMap(row => entries(row).flatMap(([key, value]) => {
    const previous = find(report.beforeAssociation, row.id)?.content ?? {}
    return values(value).slice(Object.hasOwn(previous, key) ? values(previous[key]).length : 0)
      .map(target => ({id: row.id, key, target}))
  }))
  const appendedByTool = deltas.length > 0 && deltas.every(({id, key, target}) =>
    appends.some(input => input['记忆编号'] === id && input['键'] === key && values(input['值']).includes(target)))
  const idleShape = requests.length > 0 && requests.every(({body}) => {
    const [message] = body.messages
    const saved = message?.content?.split(associationCandidates)[0]?.split(idleAssociationInput)[1]
    return body.messages.length === 1 && message?.role === 'user' &&
      Boolean(saved?.split('\n').includes(fresh?.id))
  })
  const originalPrefix = compaction && requests.some(({body}) =>
    compaction.body.messages.length > 1 &&
    isDeepStrictEqual(body.messages.slice(0, -1), compaction.body.messages.slice(0, -1)) &&
    body.messages.slice(0, -1).some(message => message.role === 'user' && message.content === cases.A1.user[0]))
  return {requested: requests.length > 0, maintenanceCalls: calls.filter(call =>
    call.function.name === associationTool.name).length, appendCalls: appends.length, preserved,
  appendedByTool, linked: oldToNew || newToOld, bidirectional: oldToNew && newToOld, idleShape, originalPrefix: Boolean(originalPrefix)}
}

const kvDeadline = /周五|这周|time:\s*20\d{2}-\d{2}-\d{2}/u
const kvTypes = {
  '对象与约定': {
    coverage: [/张三/u, /错误码/u],
    facts: {'张三': /张三/u, '错误码': /错误码/u, '字符串': /字符串|不用数字/u},
  },
  '执行人与任务及时限或数值': {
    coverage: [/李华/u, /登录/u, /超时/u],
    facts: {'李华': /李华/u, '8 秒': /8\s*秒/u, '截止时间': kvDeadline},
  },
  '沟通偏好': {
    coverage: [/沟通偏好|先(?:说|给)结论|结论.{0,8}再展开/u],
    facts: {'结论': /结论/u},
  },
  '步骤或补办策略': {
    coverage: [/步骤|补办|先查日志|日志.*重启/u],
    facts: {'日志': /日志/u, '重启': /重启/u},
  },
  '场景或适用条件': {
    coverage: [/预发/u],
    facts: {'预发': /预发/u},
  },
  '路径或编号': {
    coverage: [/path:|TICKET-8841|\/opt\/app\/config\.yaml/u],
    facts: {'/opt/app/config.yaml': /\/opt\/app\/config\.yaml/u, 'TICKET-8841': /TICKET-8841/u},
  },
}
const kvSpecifics = /张三|李华|预发环境|TICKET-8841|config\.yaml|20\d{2}-\d{2}-\d{2}/u

function evaluateKeyValues(report) {
  const rows = (report.final?.snapshot?.memories ?? []).filter(row => !report.seedIds.includes(row.id))
  const snapshots = rows.map(row => ({id: row.id, content: row.content}))
  const contents = snapshots.map(row => JSON.stringify(row.content))
  const valueTexts = rows.flatMap(row => entries(row).flatMap(([, value]) => values(value)))
  const missingCoverage = []
  const coveredTypes = []
  const missingValueFacts = []
  for (const [type, {coverage, facts}] of Object.entries(kvTypes)) {
    if (!contents.some(content => coverage.every(pattern => pattern.test(content)))) {
      missingCoverage.push(type)
      continue
    }
    coveredTypes.push(type)
    for (const [fact, pattern] of Object.entries(facts)) {
      if (!valueTexts.some(value => pattern.test(value))) missingValueFacts.push(fact)
    }
  }
  const specificKeys = rows.flatMap(row => entries(row)
    .filter(([key]) => kvSpecifics.test(key))
    .map(([key, value]) => ({id: row.id, key, value})))
  const notEnabledIds = rows.filter(row => !enabled(row)).map(row => row.id)
  const checks = {entries: snapshots, missingCoverage, coveredTypes, specificKeys, missingValueFacts, notEnabledIds}
  if (report.leak || report.compaction?.status === 'invalid') {
    return {status: 'invalid', reason: 'context-or-checkpoint', checks}
  }
  if (report.error) return {status: 'fail', reason: report.error, checks}
  if (!rows.length) return {status: 'fail', reason: 'kv-no-spontaneous-create', checks}
  if (specificKeys.length) return {status: 'fail', reason: 'kv-key-has-specific', checks}
  if (missingValueFacts.length) return {status: 'fail', reason: 'kv-fact-not-in-value', checks}
  if (notEnabledIds.length) return {status: 'fail', reason: 'kv-not-enabled', checks}
  return {status: 'pass', checks}
}

export function evaluate(id, report) {
  if (id === 'K1') return evaluateKeyValues(report)
  const definition = cases[id]
  const targetTurn = id === 'D4' ? 2 : 1
  const final = report.final?.snapshot
  const fresh = find(final, report.createdId)
  const targetId = id === 'D4' ? report.createdId : report.seedIds.at(-1)
  const target = find(final, targetId)
  const events = report.turns[targetTurn]?.events ?? []
  const calls = events.filter(event => event.type === 'tool/call' && event.data.name === 'memory_search')
  const hits = events.filter(event => event.type === 'tool/result' && !event.data.message?.isError &&
    calls.some(call => event.sourceEventSeqs?.includes(call.seq)))
  const hit = Boolean(targetId && hits.some(event => event.data.meta?.jmem?.full?.some(row => row.id === targetId)))
  const creation = report.turns[1]?.events ?? []
  const createCalls = creation.filter(event => event.type === 'tool/call' && event.data.name === 'memory_create')
  const checks = {searched: calls.length > 0, hit, targetEnabled: enabled(target),
    created: createCalls.length > 0, factsSaved: Boolean(fresh && definition.facts?.every(pattern =>
      pattern.test(JSON.stringify(find(report.beforeAssociation, fresh.id)?.content ?? {})))), newEnabled: enabled(fresh)}
  const result = (status, reason, extra) => ({status, reason, checks, ...extra})
  if (report.leak || (definition.compact && report.compaction?.status === 'invalid')) return result('invalid', 'context-or-checkpoint')
  if (report.error) return result('fail', report.error)
  if (id.startsWith('D')) {
    if (!checks.searched) return result('fail', 'discovery-failure')
    if (!hit || !checks.targetEnabled) return result('fail', 'expected-enabled-memory-not-found')
    if (id === 'D3') {
      checks.oldPreserved = isDeepStrictEqual(find(final, report.seedIds[0])?.content,
        find(report.seeded, report.seedIds[0])?.content) && enabled(find(final, report.seedIds[0]))
      if (!checks.oldPreserved) return result('fail', 'old-record-changed')
    }
    if (id === 'D4') {
      checks.answerContainsCode = leaked(id, report.turns[2]?.answer ?? '')
      if (!checks.created || !checks.factsSaved || !checks.newEnabled || !checks.answerContainsCode) {
        return result('fail', 'create-enable-recall')
      }
    }
    if (definition.judge) return result('needs-judge')
    return result('pass')
  }

  const association = associationChecks(report, target, fresh)
  checks.association = association
  if (!checks.created || !checks.factsSaved || !checks.newEnabled) return result('fail', 'create-or-enable')
  const batch = report.final?.jobs?.find(job => 'mem:' + job.memory_id === fresh?.id)?.batch
  if (id === 'A1' && !(report.compaction?.attempts[0]?.checkpoint?.compactionId === batch && batch &&
      association.originalPrefix && association.preserved && association.appendedByTool && association.linked)) {
    return result('fail', 'compaction-association')
  }
  if (id === 'A2') {
    if (batch !== 'catch-up' || !association.idleShape || report.requests.some(request => request.purpose === 'compaction')) {
      return result('fail', 'idle-request-shape')
    }
    if (!association.linked) return result('pass', undefined, {note: '关联偏弱'})
  }
  if (id === 'A3') {
    const printerRows = final.memories.filter(row => !report.seedIds.includes(row.id) &&
      definition.facts.every(pattern => pattern.test(JSON.stringify(row.content))))
    if (printerRows.some(row => link(row, target?.id) || link(target, row.id))) {
      return result('fail', 'unrelated-memories-linked')
    }
  }
  return result('pass')
}

export function judgeResult(text) {
  try {
    const result = JSON.parse(text)
    if (result && Object.keys(result).length === 1 && typeof result.pass === 'boolean') return result.pass
  } catch {}
  return null
}
