import type { RequestFailure } from './error.ts'
import z from 'zod'

const durationMs = z.int().min(1).max(2_147_483_647)

export const requestPolicySchema = z.strictObject({
  maxConcurrentRequests: z.int().positive(),
  maxRetryAfterMs: durationMs,
  attemptTimeoutMs: durationMs,
  totalTimeoutMs: durationMs,
  retryDelaysMs: z.array(durationMs),
})

export type RequestPolicy = z.infer<typeof requestPolicySchema>

const transientStatuses = new Set([408, 429, 500, 502, 503, 504])

export function isTransientFailure(failure: RequestFailure) {
  if (failure.kind === 'timeout' || failure.kind === 'connection')
    return true

  return failure.kind === 'request'
    && failure.status !== undefined
    && transientStatuses.has(failure.status)
}

export function getRetryDelayMs(
  policy: RequestPolicy,
  retry: number,
  failure: RequestFailure,
) {
  const localDelayMs = policy.retryDelaysMs[retry]

  if (localDelayMs === undefined || !isTransientFailure(failure))
    return

  if (failure.kind !== 'request' || failure.retryAfterMs === undefined)
    return localDelayMs

  if (failure.retryAfterMs <= policy.maxRetryAfterMs)
    return failure.retryAfterMs
}
