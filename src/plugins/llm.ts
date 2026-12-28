import type { Context } from '@deepseek-ai/cordis'
import type { RequestPolicy } from '../llm/request-policy.ts'
import type { LlmAdapter, LlmRequest } from '../llm/types.ts'
import { Service } from '@deepseek-ai/cordis'
import Semaphore from 'semaphore-mutex'
import { LlmError } from '../llm/error.ts'
import { frozenSnapshot } from '../shared/snapshot.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    llm: LlmService
  }
}

interface LlmProvider {
  adapter: LlmAdapter
  models: string[]
  requestPolicy: RequestPolicy
}

interface RegisteredProvider extends LlmProvider {
  slots: Semaphore
}

interface GenerationHandlers {
  onQueued?: () => void
  onStart?: () => void
  onTextDelta?: (text: string) => void
}

export default class LlmService extends Service {
  private providers = new Map<string, RegisteredProvider>()

  constructor(ctx: Context) {
    super(ctx, 'llm')
  }

  registerProvider(
    provider: string,
    { adapter, models, requestPolicy }: LlmProvider,
  ) {
    return this.ctx.effect(() => {
      if (this.providers.has(provider))
        throw new Error(`Provider 已注册 ${provider}`)

      this.providers.set(provider, {
        adapter,
        models: [...models],
        requestPolicy: frozenSnapshot(requestPolicy),
        slots: new Semaphore(requestPolicy.maxConcurrentRequests),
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

  getRequestPolicy(provider: string) {
    return this.requireProvider(provider).requestPolicy
  }

  listModels(provider: string) {
    return this.requireProvider(provider).models.slice()
  }

  async* stream(
    { provider, ...request }: LlmRequest,
    { onQueued, onStart }: Pick<GenerationHandlers, 'onQueued' | 'onStart'> = {},
  ) {
    const { adapter, slots, requestPolicy } = this.requireProvider(provider)
    const { signal } = request

    signal.throwIfAborted()

    if (slots.getCurrentCount() >= slots.getMaxCount())
      onQueued?.()

    const permit = await slots.acquire({ signal })

    try {
      signal.throwIfAborted()

      const attemptSignal = AbortSignal.any([
        signal,
        AbortSignal.timeout(requestPolicy.attemptTimeoutMs),
      ])

      onStart?.()

      for await (const chunk of adapter({ ...request, signal: attemptSignal })) {
        attemptSignal.throwIfAborted()

        yield chunk
      }

      attemptSignal.throwIfAborted()
    }
    finally {
      slots.release(permit)
    }
  }

  async generate(
    request: LlmRequest,
    handlers: GenerationHandlers = {},
  ) {
    for await (const chunk of this.stream(request, handlers)) {
      if (chunk.type === 'text-delta')
        handlers.onTextDelta?.(chunk.text)
      else if (chunk.type === 'finish')
        return chunk.result
    }

    throw new LlmError('响应流缺少最终结果', { kind: 'stream' })
  }
}
