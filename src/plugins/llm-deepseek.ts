import type { Context } from '@deepseek-ai/cordis'
import { createDeepSeekAdapter } from '../llm/deepseek.ts'

export const inject = ['llm']

export function apply(ctx: Context) {
  ctx.llm.registerAdapter('deepseek-official', createDeepSeekAdapter())
}
