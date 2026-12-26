import type { UserMessage } from '../message/user-message.ts'
import type { ModelSelection } from '../session/types.ts'

export interface GenerateTextRequest extends Pick<ModelSelection, 'provider' | 'model'> {
  readonly messages: readonly UserMessage[]
  readonly maxTokens: number
  readonly signal: AbortSignal
}

export interface TokenUsage {
  readonly uncachedInputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly outputTokens: number
  readonly totalTokens: number
}

export interface GenerateTextResult {
  readonly text: string
  readonly finishReason: 'stop' | 'max-tokens'
  readonly usage: TokenUsage
}

export type AdapterRequest = Omit<GenerateTextRequest, 'provider'>

export type LlmAdapter = (request: AdapterRequest) => Promise<GenerateTextResult>
