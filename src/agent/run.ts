import type { FinishReason, ModelMessage, ToolSet } from 'ai'
import type { StepActions, StepRecord } from './step.ts'
import { runStep } from './step.ts'

type StepReason = Exclude<FinishReason, 'tool-calls'> | 'request-failed' | 'step-limit'

interface RunOptions<Tools extends ToolSet> extends StepActions<Tools> {
  prompt: string
  maxSteps: number
}

export async function runAgent<Tools extends ToolSet>(options: RunOptions<Tools>) {
  const { prompt, maxSteps } = options

  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1)
    throw new RangeError(`maxSteps 必须是正整数`)

  const messages: ModelMessage[] = [
    { role: 'user', content: prompt },
  ]

  const steps: StepRecord[] = []

  function finish(reason: StepReason, text = '') {
    return { reason, text, steps, messages }
  }

  while (steps.length < maxSteps) {
    const step = await runStep(messages, options)

    steps.push(step)
    messages.push(...step.outputMessages)

    if (step.finishReason !== 'tool-calls')
      return finish(step.finishReason ?? 'request-failed', step.text)
  }

  return finish('step-limit')
}
