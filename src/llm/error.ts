import type { TokenUsage } from './types.ts'

export type LlmFailure
  = | { kind: 'provider-not-registered' }
    | { kind: 'missing-credential' }
    | { kind: 'context-budget-exceeded' }
    | { kind: 'stream' }
    | { kind: 'connection' }
    | { kind: 'timeout' }
    | {
      kind: 'request'
      status: number | undefined
      retryAfterMs?: number
    }
    | { kind: 'refusal' | 'invalid-response', usage: TokenUsage }

export type RequestFailure = LlmFailure | { kind: 'unknown' }

export class LlmError extends Error {
  constructor(
    message: string,
    readonly failure: LlmFailure,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'LlmError'
  }
}
