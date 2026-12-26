import type { ModelMessage } from '../message/types.ts'
import type { ModelSelection } from '../session/types.ts'

export interface ModelContext {
  systemPrompt: string
  messages: readonly ModelMessage[]
}

export interface GenerateTextRequest extends Pick<ModelSelection, 'provider' | 'model'>, ModelContext {
  maxTokens: number
  signal: AbortSignal
}

export type TokenUsage = Readonly<{
  uncachedInputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  totalTokens: number
}>

export interface GenerateTextResult {
  text: string
  finishReason: 'stop' | 'max-tokens'
  usage: TokenUsage
}

export type AdapterRequest = Omit<GenerateTextRequest, 'provider'>

export type TextStreamChunk
  = | { type: 'text-delta', text: string }
    | { type: 'finish', result: GenerateTextResult }

export type LlmAdapter = (request: AdapterRequest) => AsyncIterable<TextStreamChunk>
