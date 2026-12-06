import {createHash} from 'node:crypto'

export class EmbeddingError extends Error {
  constructor(kind, status) {
    super(kind)
    this.kind = kind
    this.status = status
  }
}
export function normalize(vector, dimensions) {
  if (!Array.isArray(vector) || vector.length !== dimensions ||
      Array.from(vector).some(value => !Number.isFinite(value))) throw new EmbeddingError('invalid-vector')
  const scale = vector.reduce((max, value) => Math.max(max, Math.abs(value)), 0)
  if (!scale) throw new EmbeddingError('zero-vector')
  const scaled = vector.map(value => value / scale)
  const norm = Math.sqrt(scaled.reduce((sum, value) => sum + value * value, 0))
  return scaled.map(value => value / norm)
}
export function decodeNativeEmbeddings(body, count, dimensions) {
  const flat = body != null && Object.hasOwn(body, 'embeddings')
  if (flat && Object.hasOwn(body, 'output')) throw new EmbeddingError('invalid-response')
  const items = flat ? body.embeddings : body?.output?.embeddings
  if (!Array.isArray(items) || items.length !== count) throw new EmbeddingError('invalid-response')
  const ordered = new Map()
  for (const item of items) {
    const index = flat ? item?.index : item?.text_index
    if (!Number.isInteger(index) || index < 0 || index >= count || ordered.has(index) ||
        Object.hasOwn(item, flat ? 'text_index' : 'index')) throw new EmbeddingError('invalid-response')
    ordered.set(index, normalize(item.embedding, dimensions))
  }
  return Array.from({length: count}, (_, index) => ordered.get(index))
}
export function dashScope({
  baseURL = 'https://dashscope.aliyuncs.com', region = 'cn-beijing',
  model = 'qwen3.7-text-embedding', dimensions = 1024, apiKey,
  fetch: request = globalThis.fetch, timeout = 15000, batchSize = model === 'text-embedding-v4' ? 10 : 20,
} = {}) {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > (model === 'text-embedding-v4' ? 10 : 20)) {
    throw new EmbeddingError('invalid-batch-size')
  }
  const endpoint = new URL('/api/v1/services/embeddings/text-embedding/text-embedding', baseURL)
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) throw new EmbeddingError('invalid-endpoint')
  async function embed(texts, text_type, signal) {
    if (typeof apiKey !== 'string' || !apiKey.trim()) throw new EmbeddingError('missing-key')
    const vectors = []
    for (let start = 0; start < texts.length; start += batchSize) {
      const batch = texts.slice(start, start + batchSize)
      let response
      try {
        response = await request(endpoint.href, {
          method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
          headers: {Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json'},
          body: JSON.stringify({model, input: {texts: batch}, parameters: {dimension: dimensions, output_type: 'dense', text_type}}),
        })
      } catch {
        throw new EmbeddingError('transport')
      }
      if (!response.ok) throw new EmbeddingError('http', response.status)
      let body
      try {
        body = await response.json()
      } catch {
        throw new EmbeddingError('invalid-response')
      }
      vectors.push(...decodeNativeEmbeddings(body, batch.length, dimensions))
    }
    return vectors
  }
  return Object.freeze({model, dimensions, identity: JSON.stringify(['dashscope', region, endpoint.origin]),
    embedDocuments: (texts, signal) => embed(texts, 'document', signal), embedQueries: (texts, signal) => embed(texts, 'query', signal)})
}
export function fakeEmbedding({model = 'synthetic-hash', dimensions = 8, vectors = {}} = {}) {
  const embed = (texts, purpose) => texts.map(text => {
    if (Object.hasOwn(vectors, text)) return [...vectors[text]]
    return Array.from({length: dimensions}, (_, i) => createHash('sha256')
      .update(JSON.stringify([purpose, model, dimensions, text, i])).digest().readInt32LE() || 1)
  })
  return Object.freeze({model, dimensions, identity: 'synthetic',
    embedDocuments: async texts => embed(texts, 'document'), embedQueries: async texts => embed(texts, 'query')})
}
