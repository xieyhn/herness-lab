import type { FinishReason } from 'ai'

type TurnFinishReason = Exclude<FinishReason, 'tool-calls'> | 'aborted' | 'request-failed' | 'step-limit'

export interface TurnEnd {
  reason: TurnFinishReason
  text: string
  unusedSupplementCount: number
}

interface StepCompletion {
  stepNo: number
  maxSteps: number
  reason: FinishReason | 'aborted' | 'request-failed'
  text: string
  cancelRequested: boolean
  hasPendingSupplements: boolean
  unusedSupplementCount: number
}

// 本步的工具全部处理后才能提交该结论。null 表示还需创建下一步。
export function decideTurnEnd(input: StepCompletion): TurnEnd | null {
  const { stepNo, maxSteps, reason, cancelRequested, hasPendingSupplements, unusedSupplementCount } = input
  if (stepNo > maxSteps)
    throw new Error('已记录的步骤超出原轮次上限')

  const text = reason === 'tool-calls'
    ? ''
    : input.text
  if (cancelRequested)
    return { reason: 'aborted', text, unusedSupplementCount }

  if (reason === 'tool-calls' || (reason === 'stop' && hasPendingSupplements)) {
    if (stepNo < maxSteps)
      return null

    return { reason: 'step-limit', text, unusedSupplementCount }
  }

  return { reason, text, unusedSupplementCount }
}
