import type { FinishReason, ModelMessage, ToolSet, UserModelMessage } from 'ai'
import type { TurnInbox } from './inbox.ts'
import type { RunControl, StepActions, StepRecord } from './step.ts'
import type { RecordProgress } from './store.ts'
import { buildStepMessages } from './messages.ts'
import { requestModel } from './step.ts'
import { pendingLocalCalls, runLocalTools } from './tools.ts'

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

// 通知失败只停用本轮订阅，不能影响模型响应和持久化。
function createTextNotifier(onText: RunControl['onText']) {
  function disable() {
    if (!onText)
      return

    onText = undefined
    process.emitWarning('流式输出通知失败，本轮将继续执行', { code: 'AGENT_TEXT_NOTIFY_FAILED' })
  }

  return (delta: string) => {
    if (!onText)
      return

    try {
      Promise.resolve(onText(delta)).catch(disable)
    }
    catch {
      disable()
    }
  }
}

export async function runAgent<Tools extends ToolSet>(options: RunOptions<Tools>) {
  const { inputMessages, inbox, maxSteps, record } = options

  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1)
    throw new RangeError(`maxSteps 必须是正整数`)

  const messages: ModelMessage[] = [...inputMessages]
  const steps: RecordedStep[] = []
  const control = {
    signal: options.signal,
    onText: createTextNotifier(options.onText),
  }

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

    const { step: modelStep, calls } = await requestModel<Tools>(messages, options.generate, control)
    const planned = pendingLocalCalls(modelStep.outputMessages)

    await record({ type: 'model-end', step: modelStep, calls: planned })

    const results = await runLocalTools<Tools>({
      planned,
      calls,
      finishReason: modelStep.finishReason,
      executeTool: options.executeTool,
      signal: options.signal,
      record,
    })

    const step = {
      ...modelStep,
      outputMessages: buildStepMessages(modelStep.outputMessages, results),
    }

    steps.push({ ...step, supplements })
    messages.push(...step.outputMessages)

    if (step.finishReason === null)
      return finish(step.interruption, step.text)

    if (options.signal.aborted)
      return finish('aborted', step.text)

    if (step.finishReason === 'stop' && inbox.pendingCount() > 0) {
      if (steps.length === maxSteps)
        return finish('step-limit', step.text)
      continue
    }

    if (step.finishReason !== 'tool-calls')
      return finish(step.finishReason, step.text)
  }

  return finish('step-limit')
}

export type RunResult = Awaited<ReturnType<typeof runAgent>>
