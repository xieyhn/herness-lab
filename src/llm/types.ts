import type { UserMessage } from '../message/user-message.ts'
import type { ModelSelection } from '../session/types.ts'

export interface GenerateTextRequest extends Pick<ModelSelection, 'provider' | 'model'> {
  readonly messages: readonly UserMessage[]
  readonly maxTokens: number
  readonly signal: AbortSignal
}

export type LlmAdapter = (request: Omit<GenerateTextRequest, 'provider'>) => Promise<string>
