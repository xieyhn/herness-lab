import type { Context } from '@deepseek-ai/cordis'
import type { LlmAdapter, LlmRequest } from '../llm/types.ts'
import { Service } from '@deepseek-ai/cordis'
import { LlmError } from '../llm/error.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    llm: LlmService
  }
}

interface LlmProvider {
  adapter: LlmAdapter
  models: string[]
}

export default class LlmService extends Service {
  private providers = new Map<string, LlmProvider>()

  constructor(ctx: Context) {
    super(ctx, 'llm')
  }

  registerProvider(provider: string, { adapter, models }: LlmProvider) {
    return this.ctx.effect(() => {
      if (this.providers.has(provider))
        throw new Error(`Provider 已注册 ${provider}`)

      this.providers.set(provider, {
        adapter,
        models: [...models],
      })

      return () => {
        this.providers.delete(provider)
      }
    }, `llm.registerProvider(${provider})`)
  }

  private requireProvider(provider: string) {
    const entry = this.providers.get(provider)

    if (!entry) {
      throw new LlmError(`未注册的 Provider ${provider}`, {
        kind: 'provider-not-registered',
      })
    }

    return entry
  }

  listModels(provider: string) {
    return this.requireProvider(provider).models.slice()
  }

  stream({ provider, ...request }: LlmRequest) {
    const { adapter } = this.requireProvider(provider)

    request.signal.throwIfAborted()

    return adapter(request)
  }

  async generate(request: LlmRequest, onTextDelta?: (text: string) => void) {
    for await (const chunk of this.stream(request)) {
      if (chunk.type === 'text-delta')
        onTextDelta?.(chunk.text)
      else if (chunk.type === 'finish')
        return chunk.result
    }

    throw new LlmError('响应流缺少最终结果', { kind: 'stream' })
  }
}
