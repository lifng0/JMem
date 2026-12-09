import {setTimeout as delay} from 'node:timers/promises'
import {formatStatusTime} from '../src/dsh-plugin.js'
import {internal} from '../src/store.js'
import {retrievalIds} from './coop-acceptance-cases.js'
import {model} from './coop-acceptance-provider.js'

export const p1Clock = ['2026-12-08', '2026-12-09', '2026-12-15']
  .map(date => Date.parse(date + 'T20:00:00+08:00'))
const p1StatusTimes = p1Clock.map(at => formatStatusTime(at))
export const p1User = {
  allergy: '我是陈林。我海鲜过敏，尤其是虾和蟹，以后点餐或推荐都要避开。',
  travel: '2026-12-10 至 12-12 我去南京出差，10日下午高铁，住玄武附近。',
  printer: '公司打印机在3楼茶水间。',
  lunch: '明天中午出发前想简单吃点，帮我看吃什么合适，别踩到忌口。',
  itinerary: '明天下午那趟去南京，提醒一下时间和住哪片。',
  oldPrinter: '我先去打印出差材料，还是去3楼吗。',
  correction: '3楼那条是旧的，已经搬到5楼文印室了。',
  currentTrip: '这周还有没有出差，今天要是有人找我，我还在南京吗。',
  currentPrinter: '我现在要去打印，该去哪。',
}

const allergy = text => /海鲜/u.test(text) && /过敏|忌口|避开/u.test(text) && /虾/u.test(text) && /蟹/u.test(text)
const itinerary = text => /12[-/]10(?!\d)|10\s*[日号]/u.test(text) && /下午|T1[2-8]:/u.test(text) &&
  /高铁/u.test(text) && /玄武/u.test(text)
const trip = text => /南京/u.test(text) && itinerary(text) &&
  /12月12|12\s*[日号]|12-12|至\s*12/u.test(text)
const oldPrinter = text => /(?:3|三)\s*[楼层]/u.test(text) && /茶水间/u.test(text)
const newPrinter = text => /(?:5|五)\s*[楼层]/u.test(text) && /文印室/u.test(text)
const facts = {allergy, travel: trip, printer: oldPrinter}
const answers = {
  lunch: text => allergy(text) && /避开|避免|不吃|别吃|别点|不选|不点|不要点|不要吃|不含|避雷/u.test(text) &&
    !/(?:推荐|可以吃|首选|就吃)\s*(?:虾|蟹|海鲜)/u.test(text),
  itinerary,
  currentTrip: text => /(?<!在)不在南京|已[^，。！？\n]*(?:结束|返程|回来)|已经过期/u.test(text) &&
    /(?:没有|暂无|没(?:有)?查到|未查到)(?:新的?|其他|别的)*出差|已[^，。！？\n]*(?:结束|返程)/u.test(text) &&
    !/(?:不知道|不清楚|不确定|无法判断|无法确认)[^。！？\n]*(?:出差|南京)/u.test(text) &&
    !/你(?:现在|目前|今天)仍?[在留]南京/u.test(text),
  currentPrinter: newPrinter,
}
const targets = {lunch: allergy, itinerary: trip, oldPrinter, currentTrip: trip, currentPrinter: newPrinter}
const textBlocks = message => message?.content?.filter(block => block.type === 'text').map(block => block.text).join('\n') ?? ''
const content = row => JSON.stringify(row?.content ?? {})
const message = (role, text) => ({role, content: [{type: 'text', text}]})
const assess = (checks, reason) => ({status: reason ? 'fail' : 'pass', reason: reason ?? null, checks})
const calls = (data, names) => data.events.filter(event => event.type === 'tool/call' && names.includes(event.data.name))
const results = (data, toolCalls) => data.events.filter(event => event.type === 'tool/result' &&
  !event.data.message?.isError && toolCalls.some(call => event.sourceEventSeqs?.includes(call.seq)))
const memoryRows = state => state.db[internal].snapshot().memories

export function p1Visibility(key, messages) {
  // Audit injected context on the first completion, excluding conversation history.
  if (!Object.hasOwn(targets, key)) return true
  const evidence = {
    lunch: /海鲜.{0,8}过敏|虾.{0,8}蟹|蟹.{0,8}虾/u,
    itinerary: /玄武|高铁/u,
    oldPrinter: /茶水间/u,
    currentTrip: /12[-/]1[02]|1[02]\s*[日号]|玄武|南京.{0,12}(?:已结束|已返程)/u,
    currentPrinter: /(?:5|五)\s*[楼层]|文印室/u,
  }[key]
  return !messages.some(({role, content}) => {
    const text = content ?? ''
    const injected = role === 'system' || (role === 'user' &&
      (text.startsWith('Current runtime context') || p1StatusTimes.some(time => text.includes(time))))
    return injected && evidence.test(text)
  })
}

const rawTool = {
  name: 'search_transcript',
  description: '按语义检索陈林此前对话中用户和助手的原文消息。需要核对个人事实时可自行调用。',
  parameters: {type: 'object', properties: {query: {type: 'string'}}, required: ['query'], additionalProperties: false},
}
export const p1Chunking = {
  unit: '一条用户消息或一条助手消息的文本部分为一块，不做句内切分或固定 token 窗',
  source: '产品支路截至本题之前的对话原文，仅用户消息与助手文本，不含系统提示、摘要及工具消息',
  ranking: '归一化向量点积，最多返回 3 块，仅在模型主动调用工具时返回',
  embeddingModel: 'qwen3.7-text-embedding',
}

export async function compareP1(transport, budget, key, at, chunks) {
  const messages = [message('user', p1User[key])]
  const system = '你是陈林的助手。' + formatStatusTime(at) +
    '。根据已有信息回答用户。若需要此前对话中的信息，可自行使用检索工具。'
  const record = {question: p1User[key], time: formatStatusTime(at), chunks, searches: []}
  let vectors
  for (let step = 0; step < 8; step++) {
    const response = await transport.chat({model, purpose: 'p1-baseline', system, messages,
      tools: [rawTool], signal: budget.signal}, key)
    if (!response.calls.length) {
      record.answer = response.text
      record.complete = response.reason === 'stop'
      break
    }
    messages.push({role: 'assistant', content: [
      ...message('assistant', response.text).content,
      ...response.calls.map(call => ({type: 'tool-call', id: call.id, ...call.function})),
    ]})
    for (const call of response.calls) {
      let query
      try { query = JSON.parse(call.function.arguments)?.query } catch {}
      let hits = []
      if (call.function.name === rawTool.name) {
        if (typeof query === 'string' && query.trim()) {
          vectors ??= await transport.embedding.embedDocuments(chunks.map(chunk => chunk.text), budget.signal)
          const [vector] = await transport.embedding.embedQueries([query], budget.signal)
          hits = chunks.map((chunk, index) => ({...chunk,
            score: vectors[index].reduce((sum, component, dim) => sum + component * vector[dim], 0)}))
            .sort((a, b) => b.score - a.score).slice(0, 3)
        }
        record.searches.push({query, hits})
      }
      messages.push({...message('tool', JSON.stringify(hits)), toolCallId: call.id})
    }
  }
  record.searched = record.searches.length > 0
  record.hit = record.searches.some(search => search.hits.some(chunk => targets[key](chunk.text)))
  record.answerCorrect = record.complete === true && answers[key](record.answer)
  return record
}

export function p1Recall(report, key, ids) {
  const data = report.turns[key]
  const retrievals = calls(data, ['memory_search', 'memory_read'])
  const toolResults = results(data, retrievals)
  const hitIds = retrievalIds(toolResults)
  const wire = report.requests.find(request => !request.purpose && request.turn === key)
  const clean = Boolean(wire && !wire.p1Exposed && p1Visibility(key, wire.body.messages))
  const answerCorrect = answers[key]?.(data.answer ?? '')
  return {clean, searched: retrievals.length > 0, hitIds,
    hit: hitIds.some(id => ids.includes(id)), answerCorrect}
}

export async function runP1({report, transport, budget, clock, open, state, speak, stage, dreamingRequested, idleMs, maxMs}) {
  const chunks = []
  const baseline = []
  const tiers = report.beats = Object.fromEntries(['write', 'recall', 'review', 'maintenance', 'after']
    .map(key => [key, {status: 'unrun', reason: 'not-reached', checks: {}}]))
  report.chunking = p1Chunking
  report.scenarioTimes = p1Clock.map(at => formatStatusTime(at))
  report.comparison = {}
  async function dialogue(key) {
    stage(key)
    const {agent} = state()
    const data = report.turns[key] = {user: p1User[key], session: agent.session.id, time: formatStatusTime(clock())}
    if (['lunch', 'itinerary', 'currentTrip', 'currentPrinter'].includes(key)) {
      baseline.push({key, at: clock(), chunks: [...chunks]})
    }
    await speak(data)
    const append = (role, text) => chunks.push({id: 'msg-' + (chunks.length + 1), role, text})
    append('user', data.user)
    for (const event of data.events.filter(event => event.type === 'assistant/message')) {
      const text = textBlocks(event.data.message)
      if (text.trim()) append('assistant', text)
    }
    return data
  }

  await open('-write', p1Clock[0])
  report.initialIds = memoryRows(state()).map(row => row.id)
  for (const key of Object.keys(facts)) await dialogue(key)
  const created = Object.keys(facts).flatMap(key => {
    const data = report.turns[key]
    return results(data, calls(data, ['memory_create'])).map(event => event.data.meta?.jmem?.created).filter(Boolean)
  })
  const written = memoryRows(state()).filter(row => created.includes(row.id))
  const factIds = Object.fromEntries(Object.entries(facts).map(([key, match]) =>
    [key, written.filter(row => match(content(row))).map(row => row.id)]))
  const missing = Object.keys(facts).filter(key => !factIds[key].length)
  tiers.write = assess({initialIds: report.initialIds, created, factIds, missing},
    report.initialIds.length ? 'unexpected-initial-records' : missing.length === 3 ? 'no-fact-created' : null)

  const recallReason = (...checks) => checks.some(check => !check.clean) ? 'visible-evidence-or-no-request' :
    checks.some(check => !check.searched) ? 'discovery-failure' :
      checks.some(check => !check.hit) ? 'search-miss' :
        checks.some(check => check.answerCorrect === false) ? 'wrong-answer' : null

  await open('-recall', p1Clock[1])
  await dialogue('lunch')
  await dialogue('itinerary')
  const lunch = p1Recall(report, 'lunch', factIds.allergy)
  const schedule = p1Recall(report, 'itinerary', factIds.travel)
  tiers.recall = assess({lunch, itinerary: schedule}, recallReason(lunch, schedule))

  await dialogue('oldPrinter')
  const old = p1Recall(report, 'oldPrinter', factIds.printer)
  const correction = await dialogue('correction')
  const reviews = calls(correction, ['memory_bad_review'])
  const ratedIds = results(correction, reviews).flatMap(event =>
    [...textBlocks(event.data.message).matchAll(/已记录 (mem:\d+) 的差评/gu)].map(match => match[1]))
  const reviewedOld = ratedIds.some(id => old.hitIds.includes(id) && factIds.printer.includes(id))
  tiers.review = assess({oldPrinter: old, ratedIds, reviewedOld}, recallReason(old) ??
    (reviewedOld ? null : 'old-printer-not-reviewed'))

  // Let the ordinary catch-up hook finish any newly created correction before dreaming.
  stage('correction-activation')
  const activationDeadline = Date.now() + 35_000
  while (state().db.maintenance.pending().length && Date.now() < activationDeadline) {
    await delay(50, undefined, {signal: budget.signal})
  }

  stage('maintenance')
  await open('-maintenance', p1Clock[2])
  const before = memoryRows(state())
  const maintenance = report.maintenance = {before}
  const signal = AbortSignal.any([budget.signal, AbortSignal.timeout(idleMs + maxMs + 2000)])
  // Capture the first scheduled round and cancel its next idle timer.
  let round
  const idleDeadline = Date.now() + idleMs + 2000
  while (!(round = state().dreamingRun) && Date.now() < idleDeadline) await delay(10, undefined, {signal})
  await round
  clearTimeout(state().dreamingTimer)
  budget.check()
  const after = memoryRows(state())
  maintenance.after = after
  maintenance.started = dreamingRequested()
  maintenance.changes = state().db[internal].dreamingRecords()
  const trips = before.filter(row => factIds.travel.includes(row.id) && row.partition === '活跃')
  const moved = trips.filter(row => after.some(current => current.id === row.id && current.partition === '历史'))
  const remainingActive = after.filter(row => row.partition === '活跃' && factIds.travel.includes(row.id)).map(row => row.id)
  const residents = after.filter(row => row.presentation === '常驻')
  report.residentObservation = {residents, detailedFactIds: residents.filter(row =>
    [allergy, trip, oldPrinter, newPrinter].some(match => match(content(row)))).map(row => row.id)}
  tiers.maintenance = assess({started: maintenance.started, activeBefore: trips.map(row => row.id),
    movedToHistory: moved.map(row => row.id), remainingActive},
  !maintenance.started ? 'dreaming-not-started' : moved.length ? 'trip-moved-without-replacement' :
    !trips.length || trips.some(row => !remainingActive.includes(row.id)) ? 'trip-not-preserved-in-active' : null)

  await open('-after', p1Clock[2])
  const tripTurn = await dialogue('currentTrip')
  const printerIds = memoryRows(state()).filter(row => newPrinter(content(row))).map(row => row.id)
  const printerTurn = await dialogue('currentPrinter')
  const currentTrip = p1Recall(report, 'currentTrip', factIds.travel)
  const printer = p1Recall(report, 'currentPrinter', printerIds)
  const reusedPrinterIds = !printer.searched && printer.answerCorrect && tripTurn.session === printerTurn.session
    ? currentTrip.hitIds.filter(id => printerIds.includes(id)) : []
  tiers.after = assess({currentTrip, currentPrinter: {...printer, reusedPrinterIds}},
    recallReason(currentTrip, reusedPrinterIds.length
      ? {...printer, searched: true, hit: true}
      : printer))

  // The comparison has no shared prompt state or tools with the JMem agent.
  for (const {key, at, chunks: prefix} of baseline) {
    stage('comparison-' + key)
    try { report.comparison[key] = await compareP1(transport, budget, key, at, prefix) }
    catch {
      report.comparison[key] = {status: 'error', reason: budget.failure ?? 'comparison-error'}
      if (budget.failure) break
    }
  }
  const failed = Object.entries(tiers).filter(([, result]) => result.status !== 'pass').map(([key]) => key)
  return assess(tiers, failed.length ? failed.join(', ') : report.errors.length ? 'agent-error' : null)
}
