import {createHash} from 'node:crypto'
import {mkdirSync} from 'node:fs'
import {conversationReviews, definitions, help, renderError, renderMemory, renderMemoryBlock,
  renderUnrated, residentSnapshot, systemPrinciples, templates, withFeedback} from './agent.js'
import {dashScope} from './embedding.js'
import {internal, openMemory} from './store.js'
import {contentKey, normalizeContentValue, object, parser} from './validation.js'
import {associationSystem, associationTool} from './association-prompt.js'
import {collectDreamingTurn, dreamingDefaults, runDreamingRound} from './dreaming.js'
export {residentHeading, residentTemplate} from './agent.js'

export const name = 'jmem'
export const inject = ['tools', 'systemPrompt', 'llm', 'tokenMeter']
export const idleAssociationInput = '本次是闲置或恢复补办。以下为本批待整理记忆，本次没有可用的压缩前文。'
export const associationCandidates = '本次检索到的已有记忆：'
export const notices = Object.freeze({
  late: 'JMem：检测到本步准备之后提交的新压缩，已阻止模型调用。请发起新一步完成启用核对。',
  budget: 'JMem：常驻快照超过估算 token 预算，保留上次配置。',
  missingSource: '创建位置未捕获。',
})

const digest = text => createHash('sha256').update(text).digest('hex')
const blocks = message => message?.content ?? []
const eventsOf = session => session.snapshotEvents()

export function formatStatusTime(now = Date.now(), zone = 'Asia/Shanghai') {
  const formatter = new Intl.DateTimeFormat('zh-CN', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  })
  const parts = formatter.formatToParts(now)
  const {year, month, day, weekday, hour, minute} = Object.fromEntries(
    parts.map(({type, value}) => [type, value]),
  )
  return `当前时间：${year.padStart(4, '0')}-${month}-${day}（${weekday}）${hour}:${minute} 北京时间`
}

function checkpoints(session) {
  const done = new Set()
  const summaries = new Map()
  const starts = new Map()
  const events = eventsOf(session)
  for (const event of events) {
    const id = event.data.compactionId
    if (event.type === 'compaction/start') starts.set(id, event)
    if (event.type === 'compaction/summary') summaries.set(event.seq, event)
    if (event.type === 'compaction/end' && !event.data.error) done.add(id)
  }
  return events.flatMap(event => {
    if (event.type !== 'user/message' || event.surfaceOp?.op !== 'replace') return []
    const [start, seq] = event.sourceEventSeqs ?? []
    const summary = summaries.get(seq)
    const id = summary?.data.compactionId
    const shadowed = summary?.data.shadowedSeqs
    if (!done.has(id) || starts.get(id)?.seq !== start || !shadowed?.length ||
      !shadowed.every(value => event.sourceEventSeqs.includes(value))) return []
    return [{id, start, shadowed, streamed: summary.data.llmStreamCall === true}]
  })
}
function originOf(exec) {
  const {session} = exec.agent
  if (exec.parent || exec.rootCallId !== exec.callId) return null
  const events = eventsOf(session)
  const call = events.findLast(event => event.type === 'tool/call' && event.data.callId === exec.callId && event.data.name === 'memory_create')
  if (!call) return null
  const assistant = events.findLast(event => event.seq < call.seq && event.type === 'assistant/message' &&
    blocks(event.data.message).some(block => block.type === 'tool-call' && block.id === exec.callId))
  // No semantic source claim. Keep visible original user inputs as a conservative fence.
  const inputs = session.surface.nodes.filter(seq => {
    const event = events[seq]
    return event?.type === 'user/message' && event.surfaceOp?.op !== 'replace' &&
      event.data.source.kind !== 'runtime-context'
  })
  return {callId: exec.callId, seq: call.seq, assistant: assistant?.seq ?? null, inputs}
}
function leftSurface(session, origin, shadowed) {
  if (!origin?.inputs || origin.assistant === null || !origin.inputs.length) return false
  const result = eventsOf(session).find(event => event.type === 'tool/result' &&
    event.sourceEventSeqs?.includes(origin.seq) && !event.data.message.isError)
  if (!result) return false
  const related = [...origin.inputs, origin.assistant, result.seq]
  const live = new Set(session.surface.nodes)
  return related.some(seq => shadowed.includes(seq)) && related.every(seq => !live.has(seq))
}
function visibleIds(session, nodes = session.surface.nodes, retrievalId) {
  const events = eventsOf(session)
  const ids = new Set()
  const latestContext = [...nodes].reverse().find(seq =>
    events[seq]?.type === 'user/message' && events[seq].data.source.kind === 'runtime-context')
  for (const seq of nodes) {
    const event = events[seq]
    if (event?.type === 'tool/result') {
      const calls = (event.sourceEventSeqs ?? []).map(index => events[index])
      if (!calls.some(call => call?.type === 'tool/call' && ['memory_search', 'memory_read'].includes(call.data.name))) continue
      const meta = event.data.meta?.jmem
      if (retrievalId && meta?.retrieval?.id !== retrievalId) continue
      const records = retrievalId ? meta.retrieval.records : meta?.full ?? []
      const fingerprints = new Set(blocks(event.data.message).flatMap(block => block.type === 'text'
        ? block.text.split('\n\n').flatMap(record => record.startsWith(templates.heading + '\n')
          ? [digest(record), digest(record.slice(templates.heading.length + 1))]
          : [digest(record)]) : []))
      for (const row of records) {
        if (fingerprints.has(row.digest)) ids.add(row.id)
      }
    }
    if (!retrievalId && seq === latestContext) {
      for (const section of event.data.source.sections ?? []) {
        if (section.name !== 'jmem-residents' || !blocks(event.data).some(block => block.type === 'text' &&
            block.text.includes(section.text))) continue
        for (const match of section.text.matchAll(/^mem:[1-9]\d*$/gmu)) ids.add(match[0])
      }
    }
  }
  return [...ids]
}
async function bounded(work, signal) {
  signal.throwIfAborted()
  let rejectAbort
  const stopped = new Promise((_, reject) => {
    rejectAbort = () => reject(signal.reason)
    signal.addEventListener('abort', rejectAbort, {once: true})
  })
  try {
    return await Promise.race([stopped, Promise.resolve().then(work)])
  } finally {
    signal.removeEventListener('abort', rejectAbort)
  }
}
const memoryId = /^mem:[1-9][0-9]*(?![\s\S])/u
const userText = text => ({role: 'user', content: [{type: 'text', text}]})

function validateAppend(call, known, eligible, parse) {
  if (call.name !== associationTool.name) throw Error('unknown association tool')
  const input = object(JSON.parse(call.args), '维护词条', ['记忆编号', '操作', '键', '值'])
  const {'记忆编号': id, '操作': operation, '键': key, '值': value} = input
  contentKey(key, '键')
  const targets = [normalizeContentValue(value, parse, '值')].flat()
  if (operation !== '追加' || !known.has(id) || !eligible(id) || /^(?:time|path|mem):/u.test(key) ||
      !targets.length || !targets.every(target => typeof target === 'string' && memoryId.test(target) &&
        target !== id && known.has(target) && eligible(target))) throw Error('invalid association append')
  return {id, key, targets: [...new Set(targets)]}
}

async function collectAssociationCalls(ctx, request) {
  const calls = new Map()
  let size = 0
  let finish
  for await (const chunk of ctx.llm.stream(request)) {
    request.signal.throwIfAborted()
    if (chunk.type === 'finish') finish = chunk.reason.kind
    if (chunk.type === 'text-delta') size += chunk.text.length
    if (chunk.type === 'tool-call-delta') {
      const call = calls.get(chunk.index) ?? {id: chunk.id, args: ''}
      if (call.id !== chunk.id || (call.name && chunk.name && call.name !== chunk.name)) {
        throw Error('inconsistent association tool call')
      }
      call.name ??= chunk.name
      call.args += chunk.argumentsDelta
      calls.set(chunk.index, call)
      size += chunk.argumentsDelta.length
    }
    if (size > 16000 || calls.size > 32) throw Error('association output exceeded limit')
  }
  if (finish !== 'stop' && !(finish === 'tool-calls' && calls.size)) throw Error('association incomplete')
  return calls.values()
}

function bindPlugin(ctx, config, embedding, fixtureReady, fixtureSearch, fixtureNow, fixtureDreaming = () => true) {
  const now = fixtureNow ?? (() => Date.now())
  if (typeof config.directory !== 'string' || !config.directory || typeof config.namespace !== 'function') {
    throw Error('JMem requires an explicit database directory and stable namespace resolver')
  }
  const {waitMs = 4000, idleMs = 300000, residentBudget = 1000, associationMaxTokens = 400} = config
  const dreaming = {...dreamingDefaults, ...config.dreaming}
  const zone = config.zone ?? 'Asia/Shanghai'
  const parse = parser(zone)
  for (const value of [waitMs, idleMs, residentBudget, associationMaxTokens,
    dreaming.idleMs, dreaming.maxMs, dreaming.maxTokens, dreaming.batchSize, dreaming.recentMs, dreaming.minBad]) {
    if (!Number.isSafeInteger(value) || value <= 0) throw Error('JMem requires positive integer limits')
  }
  mkdirSync(config.directory, {recursive: true})
  const sessions = new Map()
  const open = new Set()

  async function process(state, signal, selection, catchUp = false) {
    const {db, agent} = state
    const session = agent.session
    const completed = checkpoints(session)
    for (const checkpoint of completed) {
      if (db.maintenance.seen(session.id, checkpoint.id)) continue
      const eligible = db.maintenance.pending().filter(row => row.source?.sessionId === session.id &&
        leftSurface(session, row.origin, checkpoint.shadowed))
      db.maintenance.enqueue(session.id, checkpoint.id, eligible.map(row => row.id))
    }
    const remaining = db.maintenance.pending()
    db.maintenance.enqueue(session.id, null, remaining.filter(row => !row.batch &&
      (catchUp || (row.source?.sessionId ?? row.origin?.sessionId) && (row.source?.sessionId ?? row.origin?.sessionId) !== session.id)).map(row => row.id))
    const timeout = AbortSignal.timeout(waitMs)
    const deadline = AbortSignal.any([signal, timeout])
    const vectorDeadline = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.floor(waitMs / 2)))])
    signal.throwIfAborted()
    const ready = []
    async function repair(lane, settle) {
      for (const row of db.maintenance.workPage(lane)) {
        if (vectorDeadline.aborted) break
        // Advance only for work being attempted. A restart resumes at the next ID.
        db.maintenance.advance(lane, row.id)
        let result = row
        if (!row.ready) {
          try { result = await bounded(() => db.retry(row.id, vectorDeadline), vectorDeadline) } catch {}
        }
        signal.throwIfAborted()
        settle({...result, batch: row.batch})
      }
    }
    if (catchUp || state.firstStep) {
      await repair('relation_pending', row => {
        if (row.ready) ready.push(row)
      })
    }
    await Promise.all([
      repair('queued', row => {
        if (row.ready) ready.push(row)
        else db.maintenance.vectorPending(row.id)
      }),
      repair('relation_vector_pending', row => {
        if (row.ready) db.maintenance.relationVectorsReady(row.id)
      }),
    ])
    const groups = new Map()
    for (const row of ready) {
      const group = groups.get(row.batch) ?? []
      group.push(row)
      groups.set(row.batch, group)
    }
    for (const [batch, rows] of groups) {
      const checkpoint = completed.find(item => item.id === batch)
      const prefix = checkpoint?.streamed ? state.prefixes.get(checkpoint.start) : undefined
      let calls = []
      let incomplete = true
      try {
        if (prefix || catchUp || batch === 'catch-up') {
          ({calls, incomplete} = await bounded(() => buildAssociations(rows, prefix), deadline))
        }
        signal.throwIfAborted()
        if (!deadline.aborted) {
          db.maintenance.finishAssociations(rows.map(row => row.id), calls, incomplete, deadline)
          continue
        }
      } catch {}
      signal.throwIfAborted()
      for (const row of rows) db.maintenance.finish(row.id, null, signal)
    }

    async function buildAssociations(rows, prefix) {
      const newIds = new Set(rows.map(row => row.id))
      const candidates = new Map()
      // Each new memory contributes a full query, with the existing per-query and batch limits.
      for (const row of rows) {
        deadline.throwIfAborted()
        const terms = Object.fromEntries(Object.entries(row.content).map(([key, value]) => [key, {'值': value}]))
        const found = await db.search({'分区': '活跃', '匹配词条': terms, '返回条数': 3}, {signal: deadline})
        for (const candidate of found.results) {
          if (!candidate.low && !newIds.has(candidate.id)) candidates.set(candidate.id, candidate)
        }
      }
      const retrieved = [...candidates.values()].slice(0, 12)
      const known = new Set(retrieved.map(row => row.id))
      if (prefix) {
        for (const message of prefix) for (const block of blocks(message)) {
          if (block.type !== 'text' && block.type !== 'tool-call') continue
          const text = block.type === 'text' ? block.text : block.arguments ?? ''
          for (const match of text.matchAll(/(?<![\w:])mem:[1-9][0-9]*(?![\w:])/gu)) known.add(match[0])
        }
      } else {
        // Idle/recovery sees the saved new records as data in lieu of a transcript.
        for (const id of newIds) known.add(id)
      }
      if (known.size < 2) return {calls: [], incomplete: rows.some(row => row.phase === 'relation_pending')}
      const route = config.associationRoute ?? selection
      const messages = [...(prefix ?? []), userText(associationSystem + (prefix ? '' :
        '\n\n' + idleAssociationInput + '\n' + renderMemoryBlock(rows.map(row => withFeedback(db, row)))) +
        '\n\n' + associationCandidates + '\n' + (renderMemoryBlock(retrieved.map(row => withFeedback(db, row))) || templates.empty))]
      const request = {provider: route.provider, model: route.model, sessionId: session.id,
        signal: deadline, maxTokens: associationMaxTokens, purpose: 'jmem-association',
        tools: [associationTool], messages}
      const proposed = await collectAssociationCalls(ctx, request)
      const eligible = id => {
        if (newIds.has(id)) return true
        try { return db.read(id).status === '已启用' } catch { return false }
      }
      const calls = []
      let incomplete = false
      for (const call of proposed) {
        try { calls.push(validateAppend(call, known, eligible, parse)) }
        catch { incomplete = true }
      }
      return {calls, incomplete}
    }
  }

  ctx.on('agent/created', async ({agent}) => {
    const namespace = config.namespace(agent)
    if (typeof namespace !== 'string' || !namespace.trim() || open.has(namespace)) throw Error('JMem agent namespace is missing or already in use')
    const db = openMemory({directory: config.directory, agentId: namespace, embedding, config: {zone}})
    const life = new AbortController()
    const reviews = conversationReviews(db, agent.session.id, now)
    const state = {db, agent, life, namespace, text: '', timer: null, firstStep: true, prefixes: new Map()}
    open.add(namespace)
    sessions.set(agent.session.id, state)
    function setResidents(ids, persist = true) {
      const unique = [...new Set(ids)]
      if (unique.some(id => db.read(id).status !== '已启用')) throw Error('JMem resident must be enabled')
      const {text, usage} = residentSnapshot(db, unique, ctx.tokenMeter)
      if (usage > residentBudget) throw Error(notices.budget)
      if (persist) db.maintenance.setResidents(unique)
      state.text = text
    }
    state.setResidents = setResidents
    try {
      setResidents(db.maintenance.residentIds(), false)
      fixtureReady?.(state)
      agent.ctx.systemPrompt.section({name: 'jmem-principles', order: 400, text: systemPrinciples, interpolate: false})
      agent.ctx.systemPrompt.context({
        name: 'jmem-status',
        order: 300,
        text: () => {
          const time = formatStatusTime(now(), config.zone ?? 'Asia/Shanghai')
          const unrated = reviews.unrated()
          if (!unrated.length) return time
          const visible = new Set(visibleIds(agent.session, undefined, reviews.latest.retrievalId))
          const line = renderUnrated(unrated.filter(id => visible.has(id)))
          return line ? time + '\n' + line : time
        },
        interpolate: false,
        required: true,
      })
      agent.ctx.systemPrompt.context({name: 'jmem-residents', order: 400, text: () => {
        try { setResidents(db.maintenance.residentIds(), false) } catch {}
        return state.text
      },
        interpolate: false, required: true})
      for (const [name, definition] of Object.entries(definitions)) agent.ctx.tools.register({
        name, ...definition,
        output: {
          schema: {type: 'object', additionalProperties: true},
          render: (_input, value) => [{type: 'text', text: value.text}],
          presentationMeta: (_input, value) => ({jmem: {full: value.full ?? [], created: value.created ?? null,
            ...(value.retrieval && {retrieval: value.retrieval})}}),
        },
        async execute(input, exec) {
          try {
            exec.signal.throwIfAborted()
            if (name === 'memory_create') {
              object(input, '创建参数', ['内容'])
              const origin = originOf(exec)
              const row = await db.create(input['内容'], {source: origin ? {sessionId: agent.session.id, seq: origin.seq} : null,
                cwd: agent.session.header.cwd ?? null}, {...origin, sessionId: agent.session.id}, exec.signal)
              const values = {...row, readiness: row.ready ? templates.ready : templates.pending}
              const saved = templates.created.replace(/\{(\w+)\}/g, (_, field) => values[field])
              return {created: row.id, text: saved + (origin ? '' : ' · ' + notices.missingSource)}
            }
            if (name === 'memory_help') {
              object(input ?? {}, '帮助参数', [])
              return {text: help}
            }
            if (name === 'memory_bad_review' || name === 'memory_mark_remaining_good') {
              return {text: reviews[name](input)}
            }
            if (name === 'memory_read') object(input, '读取参数', ['记忆编号'])
            let rows
            if (name === 'memory_read') rows = [db.read(input['记忆编号'])]
            else {
              const visible = visibleIds(agent.session)
              const options = {visible, signal: exec.signal}
              const search = fixtureSearch
                ? await fixtureSearch({callId: exec.callId, input, visible, snapshot: db[internal].snapshot()},
                  () => db.search(input, {...options, trace: true}))
                : await db.search(input, options)
              rows = search.results
            }
            exec.signal.throwIfAborted()
            const detail = name === 'memory_read'
            rows = rows.map(row => withFeedback(db, row, detail ? 'detail' : 'search'))
            const records = rows.map(row => ({id: row.id, digest: digest(renderMemory(row, detail, false))}))
            const full = records.filter((_, i) => rows[i].content)
            const block = renderMemoryBlock(rows, detail) || templates.empty
            if (detail) return {text: block, full}
            const {retrievalId, ids} = reviews.retrieved(rows)
            const line = renderUnrated(ids)
            return {text: line ? block + '\n\n' + line : block, full, retrieval: {id: retrievalId, records}}
          } catch (error) {
            exec.signal.throwIfAborted()
            throw Error(renderError(error))
          }
        },
      })
      agent.ctx.on('agent/pre-step', async ({signal, modelSelection}, next) => {
        const decision = await next()
        if (decision.kind === 'enter') await process(state, AbortSignal.any([life.signal, signal]), modelSelection)
        if (decision.kind === 'enter') {
          state.firstStep = false
          try { setResidents(db.maintenance.residentIds(), false) } catch {}
        }
        return decision
      })
      const scheduleMaintenance = () => {
        state.timer = setTimeout(() => {
          if (life.signal.aborted) return
          // DSH can report idle while maintenance holds the agent's work slot.
          if (agent.status === 'running') {
            scheduleMaintenance()
            return
          }
          const route = agent.model.current()
          if (!route) return
          try {
            void agent.runMaintenance(signal =>
              process(state, AbortSignal.any([life.signal, signal]), route, true)).catch(() => {})
          } catch (error) {
            if (error instanceof Error && error.message.endsWith('already has active work')) {
              scheduleMaintenance()
            }
          }
        }, idleMs)
        state.timer.unref?.()
      }
      // This clock never acquires the dialogue agent's work slot.
      const scheduleDreaming = () => {
        clearTimeout(state.dreamingTimer)
        if (!fixtureDreaming(agent) || state.dreamingRun || life.signal.aborted || agent.status !== 'idle') return
        state.dreamingTimer = setTimeout(() => {
          if (agent.status !== 'idle' || life.signal.aborted) return
          const route = dreaming.route ?? agent.model.current()
          if (route) {
            state.dreamingRun = runDreamingRound({...dreaming, memory: db, residentBudget, route,
              tokenMeter: ctx.tokenMeter, signal: life.signal, now,
              complete: request => collectDreamingTurn(value => ctx.llm.stream(value), {
                ...request, provider: route.provider, model: route.model,
                ...(fixtureNow && {messages: [...request.messages.slice(0, 1),
                  userText(formatStatusTime(now(), config.zone ?? 'Asia/Shanghai')), ...request.messages.slice(1)]}),
                reasoningEffort: route.reasoningEffort, purpose: 'jmem-dreaming',
              }),
            }).catch(() => {
              // The round already preserved unfinished work for the next idle check.
            }).finally(() => {
              state.dreamingRun = null
              scheduleDreaming()
            })
          } else scheduleDreaming()
        }, dreaming.idleMs)
        state.dreamingTimer.unref?.()
      }
      agent.ctx.on('agent/status', ({status}) => {
        clearTimeout(state.timer)
        clearTimeout(state.dreamingTimer)
        if (status === 'idle' && !life.signal.aborted) {
          scheduleMaintenance()
          scheduleDreaming()
        }
      })
      scheduleDreaming()
    } catch (error) {
      sessions.delete(agent.session.id)
      open.delete(namespace)
      db.close()
      throw error
    }
  })
  ctx.on('agent/disposed', async ({agent}) => {
    const state = sessions.get(agent.session.id)
    if (!state) return
    clearTimeout(state.timer)
    clearTimeout(state.dreamingTimer)
    state.life.abort()
    sessions.delete(agent.session.id)
    open.delete(state.namespace)
    if (state.dreamingRun) await state.dreamingRun
    state.db.close()
  })
  ctx.on('llm/stream', (request, next) => {
    const state = sessions.get(request.sessionId)
    // Installed dsh-compaction-basic's summarizeWithLlm replays buildSummarizationInput
    // verbatim, then adds one final user instruction. The start seq binds this capture
    // to the successful summary/replacement checkpoint, even when several runs occur.
    if (state && request.purpose === 'compaction') {
      const marker = eventsOf(state.agent.session).findLast(event =>
        event.type === 'compaction/start' || event.type === 'compaction/end')
      const instruction = request.messages.at(-1)
      if (marker?.type === 'compaction/start' && instruction?.role === 'user' &&
          blocks(instruction)[0]?.text?.startsWith('You are now acting as a compaction engine for this AI coding assistant.')) {
        state.prefixes.set(marker.seq, structuredClone(request.messages.slice(0, -1)))
        if (state.prefixes.size > 32) state.prefixes.delete(state.prefixes.keys().next().value)
      }
    }
    if (state && !request.purpose && checkpoints(state.agent.session).some(checkpoint =>
      !state.db.maintenance.seen(request.sessionId, checkpoint.id))) throw Error(notices.late)
    return next()
  }, {prepend: true})
}
export function apply(ctx, config = {}) {
  const key = config.embeddingKey ?? process.env.JMEM_DASHSCOPE_API_KEY
  if (typeof key !== 'string' || !key.trim()) throw Error('JMem requires explicit DashScope configuration')
  bindPlugin(ctx, config, dashScope({...config.embeddingOptions, apiKey: key}))
}
// Only the isolated host fixture imports this. Production apply has no mock fallback.
export function applyTestFixture(ctx, config, embedding) {
  bindPlugin(ctx, config, embedding, config.onReady, config.onSearch, config.now, config.dreamingEnabled)
}
