import type { TokenUsage } from './types.ts'

type LlmFailure
  = | { kind: 'request', status: number | undefined }
    | { kind: 'refusal' | 'invalid-response', usage: TokenUsage }

export class LlmError extends Error {
  constructor(message: string, readonly failure: LlmFailure, options?: ErrorOptions) {
    super(message, options)
    this.name = 'LlmError'
  }
}
