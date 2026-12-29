import type { FinishReason, ModelMessage, ToolSet, UserModelMessage } from 'ai'
import type { TurnInbox } from './inbox.ts'
import type { RunControl, StepActions, StepRecord } from './step.ts'
import type { RecordProgress } from './store.ts'
import { runStep } from './step.ts'

type RunStopReason = Exclude<FinishReason, 'tool-calls'> | 'aborted' | 'request-failed' | 'step-limit'

export interface TurnInput {
  inputMessages: ModelMessage[]
  inbox: TurnInbox
  record: RecordProgress
}

type RecordedStep = StepRecord & {
  supplements: UserModelMessage[]
}

interface RunOptions<Tools extends ToolSet> extends StepActions<Tools>, RunControl, TurnInput {
  maxSteps: number
}

export async function runAgent<Tools extends ToolSet>(options: RunOptions<Tools>) {
  const { inputMessages, inbox, maxSteps, record } = options

  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1)
    throw new RangeError(`maxSteps 必须是正整数`)

  const messages: ModelMessage[] = [...inputMessages]
  const steps: RecordedStep[] = []

  function finish(reason: RunStopReason, text = '') {
    return { reason, text, steps }
  }

  while (steps.length < maxSteps) {
    if (options.signal.aborted)
      return finish('aborted')

    const supplements = await inbox.beginStep(
      steps.length + 1,
      record,
    )

    messages.push(...supplements)

    const { localResults, ...modelStep } = await runStep(messages, options, record)

    await record({ type: 'step-end', step: modelStep })

    const outputMessages = [...modelStep.outputMessages]

    if (localResults?.length) {
      outputMessages.push({ role: 'tool', content: localResults })
    }

    const step = { ...modelStep, outputMessages }

    steps.push({ ...step, supplements })
    messages.push(...step.outputMessages)

    if (step.finishReason === null)
      return finish(step.interruption, step.text)

    if (options.signal.aborted)
      return finish('aborted', step.text)

    if (step.finishReason === 'stop' && inbox.pendingCount() > 0)
      continue

    if (step.finishReason !== 'tool-calls')
      return finish(step.finishReason, step.text)
  }

  return finish('step-limit')
}

export type RunResult = Awaited<ReturnType<typeof runAgent>>
