import {dashScope, decodeNativeEmbeddings} from '../src/embedding.js'
import {embeddingTokensPerItem, modelWindow} from './coop-acceptance-budget.js'

export const model = 'deepseek-flash'
export const provider = 'coop-deepseek'
export const embeddingModel = 'qwen3.7-text-embedding'
const embeddingURL = 'https://dashscope.aliyuncs.com/api/v1/services/embeddings/text-embedding/text-embedding'
const ceilings = {main: 1024, compaction: 2048, 'jmem-association': 400, judge: 80, 'p1-baseline': 1024}

function wireMessage({role, content, toolCallId}) {
  if (!['system', 'assistant', 'user', 'tool'].includes(role)) throw Error('message-role')
  let text = ''
  const calls = []
  for (const block of content) {
    if (block.type === 'text') text += block.text
    else if (role === 'assistant' && block.type === 'tool-call' && typeof block.arguments === 'string') {
      calls.push({id: block.id, type: 'function', function: {name: block.name, arguments: block.arguments}})
    } else throw Error('message-block')
  }
  if (role === 'tool') return {role, content: text, tool_call_id: toolCallId}
  if (calls.length) return {role, content: text || null, tool_calls: calls}
  return {role, content: text}
}

export function containsKey(text, keys) {
  return keys.some(key => key && (text.includes(key) || text.includes(JSON.stringify(key).slice(1, -1))))
}

export function redact(value, keys) {
  const json = JSON.stringify(value, (name, entry) =>
    /^(authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|headers|env)$/iu.test(name)
      ? '[REDACTED]' : entry, 2)
  if (containsKey(json, keys)) return JSON.stringify({redacted: true})
  return json
}

export function createProvider({budget, caseId, modelKey, embeddingKey, requests, send = globalThis.fetch, beforeChat}) {
  const keys = [modelKey, embeddingKey]
  async function json(url, options, signal) {
    signal.throwIfAborted()
    if (containsKey(options.body, keys)) budget.halt('credential-in-body')
    const response = await send(url, {...options, redirect: 'error', signal})
    if (!response.ok) throw Error('provider-http')
    const payload = await response.json()
    if (containsKey(JSON.stringify(payload), keys)) budget.halt('credential-in-response')
    return payload
  }
  const embedding = dashScope({apiKey: embeddingKey, model: embeddingModel, dimensions: 1024,
    timeout: 25_000, fetch: async (url, options) => {
      if (url !== embeddingURL) budget.halt('embedding-endpoint')
      const body = JSON.parse(options.body)
      const items = body.input.texts.length
      const lane = 'embedding-' + body.parameters.text_type
      return budget.request({caseId, lane, input: items * embeddingTokensPerItem, output: 0,
        signal: options.signal}, async signal => {
        const payload = await json(url, options, signal)
        decodeNativeEmbeddings(payload, items, 1024)
        if (payload.model !== undefined && payload.model !== embeddingModel) throw Error('embedding-model')
        return {value: Response.json(payload), usage: {input: payload.usage?.total_tokens, output: 0}}
      })
    }})

  async function chat(request, turn, helpRound = false) {
    budget.check()
    const lane = request.purpose ?? 'main'
    if (!Object.hasOwn(ceilings, lane) || request.model !== model) budget.halt('model-route')
    const maxTokens = Math.min(request.maxTokens ?? ceilings[lane], ceilings[lane])
    const messages = [...(request.system ? [{role: 'system', content: request.system}] : []),
      ...request.messages.map(wireMessage)]
    const mustCallHelp = helpRound && messages.at(-1)?.role === 'user'
    const allowedTools = helpRound
      ? (mustCallHelp ? (request.tools ?? []).filter(tool => tool.name === 'memory_help') : [])
      : (request.tools ?? [])
    if (mustCallHelp && !allowedTools.length) throw Error('warmup-help-unavailable')
    const tools = allowedTools.map(({name, description, parameters}) =>
      ({type: 'function', function: {name, description, parameters}}))
    const body = {model, thinking: {type: 'disabled'}, stream: false, max_tokens: maxTokens,
      messages, ...(tools.length ? {tools} : {}),
      ...(mustCallHelp ? {tool_choice: {type: 'function', function: {name: 'memory_help'}}} : {})}
    const record = {purpose: request.purpose ?? null, turn, body}
    requests.push(record)
    beforeChat?.(record)
    return budget.request({caseId, lane, input: modelWindow, output: maxTokens, signal: request.signal}, async signal => {
      const payload = await json('https://api.deepseek.com/chat/completions', {
        method: 'POST', body: JSON.stringify(body),
        headers: {Authorization: 'Bearer ' + modelKey, 'Content-Type': 'application/json'},
      }, signal)
      const usage = {input: payload.usage?.prompt_tokens, output: payload.usage?.completion_tokens}
      if (payload.usage?.total_tokens !== usage.input + usage.output) throw Error('model-usage')
      const choice = payload.choices?.[0]
      const calls = choice?.message?.tool_calls ?? []
      const text = choice?.message?.content ?? ''
      const reason = choice?.finish_reason
      if (payload.choices?.length !== 1 || choice?.message?.role !== 'assistant' ||
          typeof text !== 'string' || !Array.isArray(calls) || !['stop', 'length', 'tool_calls'].includes(reason) ||
          (reason === 'tool_calls') !== Boolean(calls.length) ||
          calls.some(call => call?.type !== 'function' || typeof call.id !== 'string' ||
            typeof call.function?.name !== 'string' || typeof call.function?.arguments !== 'string') ||
          new Set(calls.map(call => call.id)).size !== calls.length ||
          (helpRound && (calls.length > 1 ||
            calls.some(call => !mustCallHelp || call.function.name !== 'memory_help')))) throw Error('model-response')
      const value = {text, calls, reason, usage}
      record.response = {...value, model: payload.model}
      return {value, usage}
    })
  }
  return {embedding, chat}
}

export function adapter(LlmAdapter, resolveRetryPolicy, chat) {
  return new class extends LlmAdapter {
    async resolveModel(route, id) {
      if (id !== model) throw Error('model-route')
      return {provider: route, id, name: id, context: {contextWindow: modelWindow}}
    }
    providerRetryPolicy() { return resolveRetryPolicy({mode: 'normal', maxRetries: 0}, provider) }
    async *stream(request) {
      const {text, calls, reason, usage} = await chat(request)
      if (text) yield {type: 'text-delta', index: 0, text}
      for (const [index, call] of calls.entries()) yield {type: 'tool-call-delta', index: index + 1,
        id: call.id, name: call.function.name, argumentsDelta: call.function.arguments}
      yield {type: 'usage', usage: {inputTokens: usage.input, outputTokens: usage.output}}
      yield {type: 'finish', reason: {kind: {length: 'max-tokens', tool_calls: 'tool-calls', stop: 'stop'}[reason]}}
    }
  }()
}
