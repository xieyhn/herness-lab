import type { Agent } from './types.ts'
import { Context } from '@deepseek-ai/cordis'
import { forSession } from '../session/session.ts'

const agentKey = Symbol('agent')

declare module '@deepseek-ai/cordis' {
  interface Context {
    readonly [agentKey]?: Agent
  }
}

// 为每个 Agent 创建一条拥有独立注册与清理周期的 Fiber。
function agentScopePlugin() {}

export function createAgentScope(
  loopCtx: Context,
  agent: Agent,
) {
  const fiber = loopCtx.plugin(agentScopePlugin)
  const ctx = forSession(fiber.ctx, agent.session).extend({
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
