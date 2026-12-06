import {openSync, closeSync, writeSync, fsyncSync} from 'node:fs'

export const limitNanoCny = 10_000_000_000
// Local conservative rates from the 2026-11-26 Beijing peak/uncached estimate.
export const rates = Object.freeze({modelInput: 2000, modelOutput: 8000, embeddingInput: 500})
export const modelWindow = 1_048_576
export const embeddingTokensPerItem = 131_072

export function openBudget(path, {limitNanoCny: limit = limitNanoCny} = {}) {
  if (!Number.isSafeInteger(limit) || limit < 0) throw Error('invalid-budget-limit')
  // Exclusive creation also prevents reusing a ledger after an uncertain charge.
  const fd = openSync(path, 'wx', 0o600)
  let total = 0
  let sequence = 0
  let failure
  const life = new AbortController()
  const append = row => {
    const bytes = Buffer.from(JSON.stringify(row) + '\n')
    if (writeSync(fd, bytes) !== bytes.length) throw Error('ledger-write')
    fsyncSync(fd)
  }
  try { append({event: 'start', limitNanoCny: limit, rates}) }
  catch (error) { closeSync(fd); throw error }

  const halt = code => {
    failure ??= code
    life.abort(Error(failure))
    throw Error(failure)
  }
  const check = () => life.signal.throwIfAborted()
  return {
    signal: life.signal, check, halt,
    get failure() { return failure },
    get total() { return total },
    close: () => closeSync(fd),
    async request({caseId, lane, input, output, signal}, send) {
      check()
      const deadline = AbortSignal.any([life.signal, AbortSignal.timeout(25_000), ...(signal ? [signal] : [])])
      deadline.throwIfAborted()
      const inputRate = lane.startsWith('embedding-') ? rates.embeddingInput : rates.modelInput
      const cost = (i, o) => i * inputRate + o * rates.modelOutput
      const reserved = cost(input, output)
      if (total >= limit || reserved > limit - total) halt('budget-limit')
      const requestId = ++sequence
      let value
      try {
        append({event: 'reserve', requestId, caseId, lane, input, output, nanoCny: reserved})
        total += reserved
        const response = await send(deadline)
        const {usage} = response
        value = response.value
        if (![usage?.input, usage?.output].every((value, index) =>
          Number.isSafeInteger(value) && value >= 0 && value <= [input, output][index])) throw Error('usage')
        const actual = cost(usage.input, usage.output)
        append({event: 'settle', requestId, caseId, lane, usage, nanoCny: actual})
        total += actual - reserved
      } catch {
        // Leave the reservation charged if exact usage cannot be established.
        halt('request-or-accounting-failed')
      }
      if (total >= limit) halt('budget-limit')
      check()
      return value
    },
  }
}
