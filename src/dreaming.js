import {randomUUID} from 'node:crypto'
import {agentTools, renderError, renderMemory, residentSnapshot, templates, withFeedback} from './agent.js'
import {associationTool} from './association-prompt.js'
import {dreamingDefinitions, dreamingSystem} from './dreaming-prompt.js'
import {check, object} from './validation.js'

export const dreamingDefaults = Object.freeze({
  idleMs: 600_000,
  maxMs: 90_000,
  maxTokens: 48_000,
  batchSize: 8,
  recentMs: 7 * 86_400_000,
  minBad: 1,
})

const groups = ['上次待继续', '近期差评', '新增记忆']
const statuses = ['已处理', '待继续', '暂无法判断']
const message = (text, role = 'user', source = {kind: 'user'}) =>
  ({id: randomUUID(), role, source, content: [{type: 'text', text}]})
const idOf = input => input['记忆编号']
const resultText = value => typeof value === 'string' ? value : JSON.stringify(value)

function idsOf(value, label) {
  check(Array.isArray(value) && value.length > 0, label)
  return [...new Set(value)]
}

function residents(memory, tokenMeter, limit) {
  const ids = memory.maintenance.residentIds()
  return {ids, limit, ...residentSnapshot(memory, ids, tokenMeter)}
}

function opening(memory, batch, tokenMeter, limit, recentMs) {
  const parts = []
  let first = true
  for (const [priority, title] of groups.entries()) {
    const rows = batch.filter(item => item.priority === priority)
    if (!rows.length) continue
    const records = rows.map(({row, fresh, bad, version, seen, continued, phase, note}) => {
      const reasons = [
        continued ? '上次待继续' + (note ? ' ' + JSON.stringify(note) : '') : '',
        bad && version > seen ? `近 ${recentMs / 86_400_000} 天差评 ${bad} 次` : '',
        fresh ? '新增记忆' : '',
        phase === 'relation_pending' ? '关联待补' : '',
      ].filter(Boolean)
      return renderMemory(withFeedback(memory, row), true, false) +
        '\n纳入原因 · ' + reasons.join(' · ')
    })
    parts.push(title + '\n' + (first ? templates.heading + '\n' : '') + records.join('\n\n'))
    first = false
  }
  const {ids, usage, text} = residents(memory, tokenMeter, limit)
  parts.push(`当前常驻 · ${ids.join('、') || '无'} · 占用 ${usage} token · 上限 ${limit} token`)
  if (text) parts.push(text)
  const pending = memory.maintenance.pending()
  if (pending.length) parts.push('待启用 · ' + pending.map(row => row.id).join('、'))
  return parts.join('\n\n')
}

function toolsFor(memory, {round, batch, marked, signal, tokenMeter, residentBudget, now}) {
  const byId = new Map(batch.map(item => [item.row.id, item]))
  const shared = agentTools(memory, {signal, dreamingCreate: input => memory.dreaming.create(input, round, signal)})
  const dedicated = {
    memory_maintain_entries(input) {
      const {'操作': action, '键': key, '值': value, '原值': original} = input
      check(['追加', '修改', '删除'].includes(action) && (action === '修改') === Object.hasOwn(input, '原值'),
        '操作及原值')
      return memory.dreaming.maintain(round, {id: idOf(input), action, key, value, original}, signal,
        ids => residentSnapshot(memory, ids, tokenMeter).usage, residentBudget)
    },
    memory_move_partition(input) {
      const target = input['目标分区']
      check(['活跃', '历史'].includes(target), '目标分区')
      return memory.dreaming.move(round, idsOf(idOf(input), '记忆编号'), target)
    },
    memory_query_residents() {
      const {text, ...list} = residents(memory, tokenMeter, residentBudget)
      return list
    },
    memory_update_residents(input) {
      const add = Object.hasOwn(input, '加入') ? idsOf(input['加入'], '加入') : []
      const remove = Object.hasOwn(input, '移出') ? idsOf(input['移出'], '移出') : []
      check(!add.some(id => remove.includes(id)), '同一编号不能同时加入和移出')
      const result = memory.dreaming.updateResidents(round, add, remove,
        ids => residentSnapshot(memory, ids, tokenMeter).usage, residentBudget)
      if (!result.ok) return {...result, reason: '超过常驻预算，保留原名单'}
      return {...result, unchanged: [...add, ...remove].filter(id =>
        !result.added.includes(id) && !result.removed.includes(id))}
    },
    memory_mark_progress(input) {
      check(Array.isArray(input['进度']) && input['进度'].length > 0, '进度')
      const updates = input['进度'].map(item => {
        object(item, '进度项', ['记忆编号', '结果', '说明'])
        const id = idOf(item)
        const result = item['结果']
        const note = item['说明']
        check(byId.has(id), '进度编号须属于本批')
        check(statuses.includes(result), id + ' 的进度结果')
        check(note === undefined || typeof note === 'string', id + ' 的说明')
        return {id, result, note, version: byId.get(id).version}
      })
      check(new Set(updates.map(item => item.id)).size === updates.length, '进度编号重复')
      memory.dreaming.mark(round, updates)
      for (const {id} of updates) marked.add(id)
      return updates.map(({id, result, note}) => ({id, result, note}))
    },
    memory_query_reviews(input) {
      const query = memory.reviews.query(idOf(input), {from: input['起始时间'], to: input['结束时间'], now: now()})
      const {good, bad, omitted, outside, rows} = query
      if (!good && !bad) return outside ? `反馈 · 本段没有评价 · 段外另有 ${outside} 条` : templates.noFeedback
      const summary = `反馈 · 好评 ${good} · 差评 ${bad} · 好评率 ${Math.round(good * 100 / (good + bad))}% · 不代表正确率`
      return [summary, ...(omitted ? [`另有更早评价 ${omitted} 条，可将结束时间提前再查`] : []),
        ...rows.map(({verdict, ratedAt, sessionId, retrievalId, reason}) =>
          `评价 · ${verdict === 'good' ? '好评' : '差评'} · time:${new Date(ratedAt).toISOString()} · 会话位置 ` +
          JSON.stringify({sessionId, retrievalId}) + (verdict === 'bad' ? ' · ' + JSON.stringify(reason) : '')),
      ].join('\n')
    },
  }
  const {name, ...definition} = associationTool
  return [...shared, ...Object.entries({[name]: definition, ...dreamingDefinitions}).map(([name, definition]) => ({
    name, ...definition,
    async run(input) {
      signal.throwIfAborted()
      try {
        object(input, name, Object.keys(definition.parameters.properties))
        return await dedicated[name](input)
      } catch (error) {
        signal.throwIfAborted()
        const ids = [idOf(input ?? {}), input?.['加入'], input?.['移出'],
          ...(Array.isArray(input?.['进度']) ? input['进度'].map(item => item?.['记忆编号']) : [])]
          .flat().filter(id => typeof id === 'string')
        return {ok: false, ids, reason: renderError(error)}
      }
    },
  }))]
}

function bounded(work, signal) {
  signal.throwIfAborted()
  let stop
  const aborted = new Promise((_, reject) => {
    stop = () => reject(signal.reason)
    signal.addEventListener('abort', stop, {once: true})
  })
  return Promise.race([aborted, Promise.resolve().then(work)])
    .finally(() => signal.removeEventListener('abort', stop))
}

/** A round owns one fixed batch and one tool conversation. */
export async function runDreamingRound({memory, complete, tokenMeter, residentBudget,
  signal: life, now = Date.now, route, ...options}) {
  const {maxTokens, maxMs, recentMs, batchSize, minBad} = {...dreamingDefaults, ...options}
  for (const value of [maxTokens, maxMs, recentMs, batchSize, minBad, residentBudget]) {
    check(Number.isSafeInteger(value) && value > 0, 'Dreaming 限额')
  }
  life?.throwIfAborted()
  const round = randomUUID()
  const signal = life ? AbortSignal.any([life, AbortSignal.timeout(maxMs)]) : AbortSignal.timeout(maxMs)
  const batch = memory.dreaming.begin(round, {now: now(), recentMs, batchSize, minBad, maxMs})
  if (!batch.length) return false
  const marked = new Set()
  try {
    const messages = [message(opening(memory, batch, tokenMeter, residentBudget, recentMs))]
    const tools = toolsFor(memory, {round, batch, marked, signal, tokenMeter, residentBudget, now})
    const handlers = new Map(tools.map(({name, run}) => [name, run]))
    const definitions = tools.map(({run, ...definition}) => definition)
    const prompt = message(dreamingSystem, 'system', {kind: 'system-prompt'})
    const fixedCost = tokenMeter.estimateMessage(prompt) +
      tokenMeter.estimateMessage(message(JSON.stringify(definitions)))
    const closingNote = message('本轮即将达到预算。请完成常驻评估，并标记本批进度。')
    const finishBy = performance.now() + maxMs * 0.8
    let remaining = maxTokens
    let closing = false
    while (remaining > 0) {
      let input = fixedCost + messages.reduce((sum, item) => sum + tokenMeter.estimateMessage(item), 0)
      const reserve = input + 512
      if (!closing && (remaining <= 2 * reserve || performance.now() >= finishBy)) {
        closing = true
        messages.push(closingNote)
        input += tokenMeter.estimateMessage(closingNote)
      }
      const maxTokens = Math.min(1024, remaining - input - (closing ? 0 : reserve))
      if (maxTokens <= 0) break
      const turnSignal = closing || maxMs < 100 ? signal
        : AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.ceil(finishBy - performance.now())))])
      let turn
      try {
        turn = await bounded(() => complete({system: dreamingSystem, messages: [...messages],
          tools: definitions, signal: turnSignal, maxTokens, sessionId: round}), turnSignal)
      } catch (error) {
        if (turnSignal.aborted && !signal.aborted) {
          remaining -= input + maxTokens
          continue
        }
        throw error
      }
      const {content, inputTokens, outputTokens, finish, replayState} = turn
      remaining -= Math.max(input, Number.isSafeInteger(inputTokens) ? inputTokens : 0)
      remaining -= Number.isSafeInteger(outputTokens) && outputTokens >= 0
        ? Math.max(1, outputTokens) : maxTokens
      const calls = content.filter(block => block.type === 'tool-call')
      if (finish !== 'tool-calls' || !calls.length || remaining < 0) break
      messages.push({id: randomUUID(), role: 'assistant', content,
        source: {kind: 'model', ...(route && {provider: route.provider, model: route.model}),
          ...(replayState && {replayState})}})
      for (const call of calls) {
        const handler = handlers.get(call.name)
        let input
        try { input = JSON.parse(call.arguments) } catch {}
        const result = handler && input !== undefined ? await bounded(() => handler(input), signal)
          : {ok: false, reason: '未知工具或无效的 JSON 参数'}
        messages.push({...message(resultText(result), 'tool', {kind: 'tool', callId: call.id}), toolCallId: call.id,
          ...(result?.ok === false && {isError: true})})
      }
      if (closing && marked.size === batch.length) break
    }
  } finally {
    memory.dreaming.end(round, batch, marked)
  }
  return true
}

export async function collectDreamingTurn(stream, request) {
  const blocks = new Map()
  let inputTokens
  let outputTokens
  let finish
  let replayState
  let size = 0
  for await (const chunk of stream(request)) {
    request.signal.throwIfAborted()
    const previous = blocks.get(chunk.index)
    if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
      const type = chunk.type === 'text-delta' ? 'text' : 'reasoning'
      blocks.set(chunk.index, {type, text: (previous?.text ?? '') + chunk.text})
      size += chunk.text.length
    } else if (chunk.type === 'tool-call-delta') {
      const {id, name = previous?.name, argumentsDelta} = chunk
      if (previous && (previous.id !== id || (previous.name && previous.name !== name))) {
        throw Error('Dreaming tool call changed during streaming')
      }
      blocks.set(chunk.index, {type: 'tool-call', id, name, arguments: (previous?.arguments ?? '') + argumentsDelta})
      size += argumentsDelta.length
    } else if (chunk.type === 'block-end' && !previous) {
      blocks.set(chunk.index, chunk.block)
      size += JSON.stringify(chunk.block).length
    } else if (chunk.type === 'usage') {
      inputTokens = chunk.usage.inputTokens
      outputTokens = chunk.usage.outputTokens
    } else if (chunk.type === 'finish') {
      finish = chunk.reason.kind
      replayState = chunk.replayState
    }
    if (size > 64_000 || blocks.size > 64) throw Error('Dreaming output exceeded limit')
  }
  return {content: [...blocks].sort(([a], [b]) => a - b).map(([, block]) => block),
    inputTokens, outputTokens, finish, replayState}
}
