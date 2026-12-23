import type { Context } from '@deepseek-ai/cordis'

export const inject = ['personaPrefix']

export interface AgentLoop {
  getPrompt: () => string
}

export function apply(ctx: Context) {
  const personaPrefix: string = ctx.get('personaPrefix')

  const agentLoop: AgentLoop = {
    getPrompt() {
      return personaPrefix
    },
  }

  ctx.provide('agentLoop', agentLoop)
}
