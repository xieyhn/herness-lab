import type { RequestTrace } from './trace.ts'
import { estimateCost } from '../llm/cost.ts'

export function summarizeUsage(requests: RequestTrace[]) {
  const groups = Map.groupBy(requests, item => item.purpose)

  return Array.from(groups, ([purpose, group]) => {
    let attempts = 0
    let retries = 0
    let unknown = 0
    let unpriced = 0
    let tokens = 0
    let low = 0
    let high = 0

    for (const request of group) {
      retries += request.retry
      attempts += request.attempts.size

      for (const usage of request.attempts.values()) {
        if (!usage) {
          unknown++
          continue
        }

        tokens += usage.totalTokens

        const cost = estimateCost(
          request.provider,
          request.model,
          usage,
        )

        if (!cost) {
          unpriced++
          continue
        }

        low += cost.low
        high += cost.high
      }
    }

    const known = attempts - unknown

    return {
      purpose,
      prepared: group.length,
      attempts,
      retries,
      unknown,
      unpriced,
      knownTokens: known ? tokens : null,
      knownCost: known > unpriced
        ? { low, high }
        : null,
    }
  })
}
