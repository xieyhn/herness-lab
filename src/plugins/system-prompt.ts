import type { Context } from '@deepseek-ai/cordis'

interface Config {
  personaPrefix: string
}

export function apply(ctx: Context, config: Config) {
  ctx.provide('personaPrefix', config.personaPrefix)
}
