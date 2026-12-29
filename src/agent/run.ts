import type { FinishReason, ModelMessage, ToolSet } from 'ai'
import type { RunControl, StepActions, StepRecord } from './step.ts'
import { runStep } from './step.ts'

type RunStopReason = Exclude<FinishReason, 'tool-calls'> | 'aborted' | 'request-failed' | 'step-limit'

interface RunOptions<Tools extends ToolSet> extends StepActions<Tools>, RunControl {
  inputMessages: ModelMessage[]
  maxSteps: number
}

export async function runAgent<Tools extends ToolSet>(options: RunOptions<Tools>) {
  const { inputMessages, maxSteps } = options

  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1)
    throw new RangeError(`maxSteps 必须是正整数`)

  const messages: ModelMessage[] = [...inputMessages]
  const steps: StepRecord[] = []

  function finish(reason: RunStopReason, text = '') {
    return { reason, text, steps }
  }

  while (steps.length < maxSteps) {
    if (options.signal.aborted)
      return finish('aborted')

    const step = await runStep(messages, options)

    steps.push(step)
    messages.push(...step.outputMessages)

    if (step.finishReason === null)
      return finish(step.interruption, step.text)

    if (options.signal.aborted)
      return finish('aborted', step.text)

    if (step.finishReason !== 'tool-calls')
      return finish(step.finishReason, step.text)
  }

  return finish('step-limit')
}

export type RunResult = Awaited<ReturnType<typeof runAgent>>
