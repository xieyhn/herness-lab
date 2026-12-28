import type { Context } from '@deepseek-ai/cordis'
import { createAgentFactory } from '../agent/factory.ts'

export const inject = [
  'agents',
  'sessions',
  'sessionData',
  'systemPrompt',
  'agentPresets',
  'llm',
  'tools',
]

export function apply(loopCtx: Context) {
  const { factory, shutdown } = createAgentFactory(loopCtx)

  loopCtx.effect(() => shutdown, 'agentLoop.disposeAgents()')
  loopCtx.agents.setFactory(factory)
}
