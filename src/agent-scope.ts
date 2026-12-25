import type { Agent } from './plugins/agent.ts'
import { Context } from '@deepseek-ai/cordis'

const agentKey = Symbol('agent')

declare module '@deepseek-ai/cordis' {
  interface Context {
    readonly [agentKey]?: Agent
  }
}

function agentScopePlugin() {}

export function createAgentScope(
  loopCtx: Context,
  agent: Agent,
) {
  const fiber = loopCtx.plugin(agentScopePlugin)
  const ctx = fiber.ctx.extend({
    [agentKey]: agent,
  })

  async function dispose() {
    await fiber.dispose()

    while (fiber.inertia)
      await fiber.inertia
  }

  return {
    ctx,
    rawDispose: fiber.dispose,
    dispose,
  }
}

export function createAgentEventTarget(agent: Agent) {
  return {
    [Context.filter](listenerCtx: Context) {
      const owner = listenerCtx[agentKey]

      return owner === undefined || owner === agent
    },
  }
}

export type AgentEventTarget = ReturnType<typeof createAgentEventTarget>
