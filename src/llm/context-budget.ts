import type { LlmConfig, ModelContext } from './types.ts'

export interface ContextLimits {
  contextLimitTokens: number
  headroomTokens: number
}

function estimateTextTokens(text: string) {
  let tokenTenths = 0

  for (const char of text) {
    const isAscii = char.charCodeAt(0) < 128
    tokenTenths += isAscii ? 3 : 6
  }

  return Math.ceil(tokenTenths / 10)
}

export function estimateListTokens(items: readonly unknown[]) {
  if (!items.length)
    return 0

  return estimateTextTokens(JSON.stringify(items))
}

export function measureContextBudget(
  { systemPrompt, messages }: ModelContext,
  { tools, maxTokens }: Pick<LlmConfig, 'tools' | 'maxTokens'>,
  { contextLimitTokens, headroomTokens }: ContextLimits,
) {
  const systemTokens = estimateTextTokens(systemPrompt)
  const messageTokens = estimateListTokens(messages)
  const toolTokens = estimateListTokens(tools)
  const estimatedInputTokens = systemTokens + messageTokens + toolTokens

  const inputBudgetTokens = contextLimitTokens - maxTokens - headroomTokens

  return {
    contextLimitTokens,
    headroomTokens,
    systemTokens,
    messageTokens,
    toolTokens,
    estimatedInputTokens,
    inputBudgetTokens,
    remainingInputTokens: inputBudgetTokens - estimatedInputTokens,
  }
}

export type ContextBudget = ReturnType<typeof measureContextBudget>
