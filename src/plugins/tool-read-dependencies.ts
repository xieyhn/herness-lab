import type { Context } from '@deepseek-ai/cordis'
import { createReadDependenciesTool } from '../tools/read-dependencies.ts'

export const inject = ['tools']

export function apply(ctx: Context) {
  const packageUrl = new URL('package.json', ctx.baseUrl)
  ctx.tools.register(createReadDependenciesTool(packageUrl))
}
