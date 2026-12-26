import type { AssistantBlock, ModelMessage } from '../message/types.ts'
import type { ModelSelection } from '../session/types.ts'
import type { ToolSchema } from '../tools/types.ts'

export interface ModelContext {
  systemPrompt: string
  messages: readonly ModelMessage[]
}

export interface LlmConfig extends Pick<ModelSelection, 'provider' | 'model'> {
  maxTokens: number
  tools: ToolSchema[]
}

export interface LlmRequest extends LlmConfig, ModelContext {
  signal: AbortSignal
}

export type TokenUsage = Readonly<{
  uncachedInputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  totalTokens: number
}>

export interface LlmResult {
  content: AssistantBlock[]
  finishReason: 'stop' | 'max-tokens' | 'tool-calls'
  usage: TokenUsage
}

export type AdapterRequest = Omit<LlmRequest, 'provider'>

export type LlmStreamChunk
  = | { type: 'text-delta', text: string }
    | { type: 'finish', result: LlmResult }

export type LlmAdapter = (request: AdapterRequest) => AsyncIterable<LlmStreamChunk>
