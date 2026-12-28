import type { RequestFailure } from './error.ts'
import z from 'zod'

const durationMs = z.int().min(1).max(2_147_483_647)

export const requestPolicySchema = z.strictObject({
  attemptTimeoutMs: durationMs,
  totalTimeoutMs: durationMs,
  retryDelaysMs: z.array(durationMs),
})

export type RequestPolicy = z.infer<typeof requestPolicySchema>

const transientStatuses = new Set([408, 500, 502, 503, 504])

export function isTransientFailure(failure: RequestFailure) {
  if (failure.kind === 'timeout' || failure.kind === 'connection')
    return true

  return failure.kind === 'request'
    && failure.status !== undefined
    && transientStatuses.has(failure.status)
}
