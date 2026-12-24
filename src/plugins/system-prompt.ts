import type { Context } from '@deepseek-ai/cordis'

declare module '@deepseek-ai/cordis' {
  interface Context {
    personaPrefix: string
  }
}

interface Config {
  personaPrefix: string
}

export function apply(ctx: Context, config: Config) {
  ctx.provide('personaPrefix', config.personaPrefix)
}
