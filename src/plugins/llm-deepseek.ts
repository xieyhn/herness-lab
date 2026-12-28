import type { Context } from '@deepseek-ai/cordis'
import { createDeepSeekAdapter } from '../llm/deepseek.ts'
import { requestPolicySchema } from '../llm/request-policy.ts'

export const inject = ['llm']

export function apply(ctx: Context, config: unknown) {
  ctx.llm.registerProvider('deepseek-official', {
    adapter: createDeepSeekAdapter(),
    requestPolicy: requestPolicySchema.parse(config),
    models: ['deepseek-flash', 'deepseek-v4-pro'],
  })
}
