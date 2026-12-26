import type { Context } from '@deepseek-ai/cordis'
import type { GenerateTextRequest, LlmAdapter } from '../llm/types.ts'
import { Service } from '@deepseek-ai/cordis'
import { LlmError } from '../llm/error.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    llm: LlmService
  }
}

export default class LlmService extends Service {
  private readonly adapters = new Map<string, LlmAdapter>()

  constructor(ctx: Context) {
    super(ctx, 'llm')
  }

  registerAdapter(provider: string, adapter: LlmAdapter) {
    return this.ctx.effect(() => {
      if (this.adapters.has(provider))
        throw new Error(`Provider 已注册 ${provider}`)

      this.adapters.set(provider, adapter)

      return () => {
        this.adapters.delete(provider)
      }
    }, `llm.registerAdapter(${provider})`)
  }

  streamText({ provider, ...request }: GenerateTextRequest) {
    const adapter = this.adapters.get(provider)

    if (!adapter)
      throw new LlmError(`未注册的 Provider ${provider}`, { kind: 'provider-not-registered' })

    request.signal.throwIfAborted()

    return adapter(request)
  }

  async generateText(request: GenerateTextRequest, onTextDelta?: (text: string) => void) {
    for await (const chunk of this.streamText(request)) {
      if (chunk.type === 'text-delta')
        onTextDelta?.(chunk.text)
      else if (chunk.type === 'finish')
        return chunk.result
    }

    throw new LlmError('响应流缺少最终结果', { kind: 'stream' })
  }
}
