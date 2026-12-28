import type { Context } from '@deepseek-ai/cordis'
import { createDeepSeekAdapter } from '../llm/deepseek.ts'

export const inject = ['llm']

export function apply(ctx: Context) {
  ctx.llm.registerProvider('deepseek-official', {
    adapter: createDeepSeekAdapter(),
    models: ['deepseek-flash', 'deepseek-v4-pro'],
  })
}
