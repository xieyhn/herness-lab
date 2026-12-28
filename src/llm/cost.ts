import type { TokenUsage } from './types.ts'

const offPeakCnyPerMillion = new Map([
  [
    'deepseek-flash',
    { input: 1, read: 0.02, output: 4 },
  ],
  [
    'deepseek-v4-pro',
    { input: 4.5, read: 0.15, output: 13.5 },
  ],
])

export function estimateCost(
  provider: string,
  model: string,
  usage: TokenUsage,
) {
  const price = offPeakCnyPerMillion.get(model)

  if (provider !== 'deepseek-official' || !price || usage.cacheWriteTokens !== 0)
    return null

  const low = (
    usage.uncachedInputTokens * price.input
    + usage.cacheReadTokens * price.read
    + usage.outputTokens * price.output
  ) / 1_000_000

  return {
    low,
    high: low * 2,
  }
}
