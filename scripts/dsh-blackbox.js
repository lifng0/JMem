import assert from 'node:assert/strict'
import {mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {createRequire} from 'node:module'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {applyTestFixture} from '../src/dsh-plugin.js'
import {fakeEmbedding} from '../src/embedding.js'
import {internal} from '../src/store.js'

const [, , modules, caseFile] = process.argv
if (!modules || !caseFile) throw Error('usage: node scripts/dsh-blackbox.js <official-node_modules> <scenario.json>')
const requireFrom = createRequire(resolve(modules, 'resolver.cjs'))
const load = name => import(pathToFileURL(requireFrom.resolve('@deepseek-ai/' + name)))
const scenario = JSON.parse(readFileSync(caseFile, 'utf8'))
const vectors = scenario.embeddingVectors
const fixedModel = 'synthetic-dsh-fixed-8'
if (vectors !== undefined) {
  assert.ok(vectors && typeof vectors === 'object' && !Array.isArray(vectors), 'embeddingVectors must be a dictionary')
  for (const vector of Object.values(vectors)) {
    assert.ok(Array.isArray(vector) && vector.length === 8 && vector.every(Number.isFinite),
      'embeddingVectors values must contain 8 finite numbers')
  }
}
const directory = mkdtempSync(resolve('.jmem-dsh-'))
const requests = []
const states = []
const errors = []
let state
let ctx
let handle
try {
  const {Context} = await load('cordis')
  const [{default: projections}, {default: sessions}, {default: agents}, {default: llm, LlmAdapter},
    {default: systemPrompt}, {default: tools}, native, {default: loop},
    {default: meter}, {default: compaction}, messages] = await Promise.all(
    ['dsh-session-projection', 'dsh-session', 'dsh-agent', 'dsh-llm', 'dsh-system-prompt',
      'dsh-tools', 'dsh-tool-executor-native', 'dsh-agent-loop', 'dsh-token-meter',
      'dsh-compaction-basic', 'dsh-llm/message'].map(load))
  ctx = new Context()
  for (const plugin of [projections, sessions, agents, llm, systemPrompt, tools, native, loop, meter, compaction]) {
    ctx.plugin(plugin, plugin === compaction ? scenario.compaction ?? {} : {})
  }
  // Empty Cordis graph: no official provider adapter is mounted by this runner.
  for (let i = 0; i < 100 && !(ctx.agentLoop && ctx.compaction && ctx.tokenMeter); i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  if (!ctx.agentLoop || !ctx.compaction) throw Error('official host services did not start')
  const replies = [...(scenario.replies ?? [])]
  const associations = [...(scenario.associations ?? [])]
  let callId = 0
  let failVectors = false
  let failTerm
  let window = scenario.contextWindow ?? 32000
  let cancelOnAssociation
  let pendingRegion
  const fake = vectors === undefined ? fakeEmbedding() : fakeEmbedding({model: fixedModel, dimensions: 8, vectors})
  class FixtureAdapter extends LlmAdapter {
    async resolveModel(provider, model) {
      return {provider, id: model, name: model, context: {contextWindow: model === 'small' ? (scenario.smallWindow ?? 4500) : window}}
    }
    async *stream(request) {
      const {signal, ...record} = request
      requests.push(structuredClone(record))
      signal?.throwIfAborted()
      let reply
      if (request.purpose === 'compaction') reply = {text: scenario.summary ?? '概要。'}
      else if (request.purpose === 'jmem-association') {
        const association = associations.shift() ?? []
        if (cancelOnAssociation) {
          setTimeout(() => cancelOnAssociation?.(), 5)
        }
        if (association.delay) await new Promise(resolve => setTimeout(resolve, association.delay))
        if (association.invalid !== undefined) yield {type: 'text-delta', index: 0, text: association.invalid}
        for (const [index, input] of (association.calls ?? []).entries()) {
          const id = 'synthetic-call-' + ++callId
          const args = JSON.stringify(input)
          yield {type: 'tool-call-delta', index, id, name: 'memory_maintain_entries', argumentsDelta: args.slice(0, 5)}
          yield {type: 'tool-call-delta', index, id, argumentsDelta: args.slice(5)}
        }
        yield {type: 'finish', reason: {kind: association.calls?.length ? 'tool-calls' : 'stop'}}
        return
      } else {
        reply = replies.shift()
        if (!reply) throw Error('synthetic scenario ran out of main replies')
      }
      if (reply.error) {
        yield {type: 'finish', reason: {kind: 'error', failure: {code: reply.error, message: 'scripted provider error'}}}
        return
      }
      if (reply.tool) yield {type: 'tool-call-delta', index: 0, id: 'synthetic-call-' + ++callId,
        name: reply.tool, argumentsDelta: JSON.stringify(reply.input)}
      else yield {type: 'text-delta', index: 0, text: reply.text}
      yield {type: 'finish', reason: {kind: 'stop'}}
    }
  }
  ctx.llm.registerAdapter(['jmem-fixture'], new FixtureAdapter())
  ctx.on('agent/error', ({error}) => errors.push(error.message))
  ctx.plugin({name: 'jmem-fixture-plugin', inject: ['tools', 'systemPrompt', 'llm', 'tokenMeter'], apply(plugin) {
    applyTestFixture(plugin, {
      directory, namespace: () => 'explicit-synthetic-agent', onReady: value => { state = value },
      waitMs: scenario.waitMs ?? 1000, idleMs: scenario.idleMs ?? 300000,
      residentBudget: scenario.residentBudget ?? 1000,
    }, {...fake, embedDocuments: (...args) => {
      if (failVectors || failTerm && args[0].includes(failTerm)) throw Error('synthetic embedding failure')
      return fake.embedDocuments(...args)
    }})
  }})
  ctx.on('agent/pre-step', async ({agent, signal}, next) => {
    if (pendingRegion) {
      const {positions, record} = pendingRegion
      pendingRegion = null
      const nodes = agent.session.surface.nodes
      try { record(await ctx.compaction.compactRegion(nodes[positions[0]], nodes[positions[1]], agent, signal)) }
      catch (error) { record({error: error.message, cause: error.cause?.message}) }
    }
    return next()
  }, {prepend: true})
  await new Promise(resolve => setTimeout(resolve, 30))
  let sessionNumber = 0
  const start = () => ctx.agents.create({sessionId: 'synthetic-t171-session-' + ++sessionNumber,
    agentOptions: {provider: 'jmem-fixture', model: 'scripted'}, meta: {cwd: resolve('synthetic')}})
  handle = await start()
  let {agent} = handle
  const retiredEvents = []
  assert.ok(state, 'JMem attach failed')
  for (const step of scenario.steps) {
    let detail
    if (step.user !== undefined) {
      if (step.region) pendingRegion = {positions: step.region, record: value => {detail = value}}
      if (step.cancelOnAssociation) cancelOnAssociation = () => agent.cancel({kind: 'user'})
      agent.followup(messages.createUserMessage({source: {kind: 'input'}, content: [{type: 'text', text: step.user + ' 合成填充。'.repeat(step.padding ?? 0)}]}))
      await agent.whenIdle()
      cancelOnAssociation = undefined
      if (step.settleMs) await new Promise(resolve => setTimeout(resolve, step.settleMs))
    } else if (step.pauseMs) {
      await new Promise(resolve => setTimeout(resolve, step.pauseMs))
      await agent.whenIdle()
    } else if (step.restart) {
      retiredEvents.push(...agent.session.snapshotEvents())
      await handle.dispose()
      handle = await start()
      agent = handle.agent
    } else if (step.switchModel) {
      agent.model.select({provider: 'jmem-fixture', model: step.switchModel})
    } else if (step.window) {
      window = step.window
    } else if (Object.hasOwn(step, 'failTerm')) {
      failTerm = step.failTerm
    } else if (step.compact) {
      try { detail = await ctx.compaction.compactNow(agent, AbortSignal.timeout(5000)) }
      catch (error) { detail = {error: error.message, cause: error.cause?.message} }
    } else if (step.residents) {
      try { state.setResidents(step.residents) } catch (error) { detail = {error: error.message} }
    } else if (step.failVectors !== undefined) failVectors = step.failVectors
    else throw Error('unsupported fixture step')
    states.push({step, detail, snapshot: state.db[internal].snapshot(), jobs: state.db.maintenance.jobs()})
  }
  const events = agent.session.snapshotEvents()
  console.log(JSON.stringify({synthetic: true, host: requireFrom('@deepseek-ai/dsh/package.json').version,
    node: process.version, ...(vectors === undefined ? {} : {embeddingModel: fixedModel}), requests, events, retiredEvents, states, errors}, null, 2))
} finally {
  await handle?.dispose()
  await ctx?.fiber?.dispose?.()
  rmSync(directory, {recursive: true})
}
