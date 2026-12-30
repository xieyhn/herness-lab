import type { FinishReason, ModelMessage, streamText, ToolSet, UserModelMessage } from 'ai'
import type { TurnInbox } from './inbox.ts'
import type { ResponseMessage } from './messages.ts'
import type { ModelRequestSummary } from './model-request.ts'
import type { RecordProgress } from './store.ts'
import type { ToolDispatch } from './tools.ts'
import { buildStepMessages } from './messages.ts'
import { requestModel } from './model-request.ts'
import { runLocalTools } from './tools.ts'

type AgentLoopStopReason = Exclude<FinishReason, 'tool-calls'> | 'aborted' | 'request-failed' | 'step-limit'

export interface TurnControl {
  signal: AbortSignal
  onText?: (delta: string) => void
}

export interface StepActions<Tools extends ToolSet> extends ToolDispatch<Tools> {
  generate: (
    messages: ModelMessage[],
    signal: AbortSignal,
  ) => ReturnType<typeof streamText<Tools>>
}

export interface TurnInput {
  inputMessages: ModelMessage[]
  inbox: TurnInbox
  record: RecordProgress
}

export type StepRecord = ModelRequestSummary & {
  supplements: UserModelMessage[]
  outputMessages: ResponseMessage[]
}

export type AgentLoop = (input: TurnInput, control: TurnControl) => Promise<AgentLoopResult>

interface AgentLoopOptions<Tools extends ToolSet> extends StepActions<Tools>, TurnControl, TurnInput {
  maxSteps: number
}

// 通知失败只停用本轮订阅，不能影响模型响应和持久化。
function createTextNotifier(onText: TurnControl['onText']) {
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

export async function runAgentLoop<Tools extends ToolSet>(options: AgentLoopOptions<Tools>) {
  const { inputMessages, inbox, maxSteps, record, signal, generate, getTool, authorizeTool } = options

  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1)
    throw new RangeError(`maxSteps 必须是正整数`)

  const messages = [...inputMessages]
  const steps: StepRecord[] = []
  const control = {
    signal,
    onText: createTextNotifier(options.onText),
  }

  async function executeStep(stepNo: number): Promise<StepRecord> {
    const batch = stepNo === 1
      ? undefined
      : inbox.prepareBatch()
    const supplements = batch?.messages ?? []

    await record({ type: 'step-start', stepNo, supplements })

    batch?.confirmIncluded(stepNo)
    messages.push(...supplements)

    const { modelResult, pendingCalls } = await requestModel<Tools>(messages, generate, control)

    await record({ type: 'model-end', modelResult, calls: pendingCalls })

    const localResults = await runLocalTools<Tools>({
      calls: pendingCalls,
      finishReason: modelResult.finishReason,
      getTool,
      authorizeTool,
      signal,
      record,
    })

    const { modelMessages, ...summary } = modelResult
    return {
      ...summary,
      supplements,
      outputMessages: buildStepMessages(modelMessages, localResults),
    }
  }

  function finish(reason: AgentLoopStopReason, text = '') {
    return { reason, text, steps }
  }

  while (steps.length < maxSteps) {
    if (signal.aborted)
      return finish('aborted')

    const step = await executeStep(steps.length + 1)
    steps.push(step)
    messages.push(...step.outputMessages)

    if (step.finishReason === null)
      return finish(step.interruption, step.text)

    if (signal.aborted)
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

export type AgentLoopResult = Awaited<ReturnType<typeof runAgentLoop>>
