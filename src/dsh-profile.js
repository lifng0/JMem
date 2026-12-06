import {apply as applyJMem, inject} from './dsh-plugin.js'

export const name = 'jmem-profile'
export {inject}

// One configured profile namespace. Use the programmable entry for per-agent routing.
export function apply(ctx, {directory, agentNamespace, ...options} = {}) {
  if (typeof agentNamespace !== 'string' || !agentNamespace.trim()) {
    throw Error('JMem profile requires a stable agentNamespace')
  }
  applyJMem(ctx, {...options, directory, namespace: () => agentNamespace})
}
