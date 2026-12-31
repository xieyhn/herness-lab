import type { FinishReason, ModelMessage, ToolResultPart, ToolSet, UserModelMessage } from 'ai'
import type { TurnInbox } from './inbox.ts'
import type { Generate, ModelCall, ModelCallResponded } from './model-request.ts'
import type { RecordProgress } from './store.ts'
import type { GetTool } from './tool-catalog.ts'
import type { ToolCallPlan } from './tool-plan.ts'
import { buildStepMessages } from './messages.ts'
import { requestModel } from './model-request.ts'
import { planToolCalls } from './tool-plan.ts'
import { runLocalTools } from './tools.ts'

export type AgentLoopFinishReason = Exclude<FinishReason, 'tool-calls'> | 'aborted' | 'request-failed' | 'step-limit'

export interface TurnOptions {
  signal?: AbortSignal
  onText?: (delta: string) => void
}

export interface TurnControl extends TurnOptions {
  signal: AbortSignal
}

export interface AgentLoopResume {
  completedSteps: Step[]
  pausedStep: PausedStep
  toolCallPlans: ToolCallPlan[]
  unusedSupplementCount: number
}

interface TurnInput extends TurnControl {
  inputMessages: ModelMessage[]
  inbox: TurnInbox
  record: RecordProgress
  resume?: AgentLoopResume
}

interface StepCore {
  supplements: UserModelMessage[]
  model: ModelCall
}

interface ToolCallResponse extends ModelCallResponded {
  finishReason: 'tool-calls'
}

export interface PausedStep extends StepCore {
  model: ToolCallResponse
}

export interface Step extends StepCore {
  localToolResults: ToolResultPart[]
}

interface StepPause {
  type: 'tool-approval'
  turnId: number
  stepNo: number
}

interface StepPaused {
  status: 'paused'
  pause: StepPause
  unusedSupplementCount: number
}

interface StepFinished {
  status: 'finished'
  step: Step
}

type StepOutcome = StepFinished | StepPaused

export interface AgentLoopFinished {
  status: 'finished'
  reason: AgentLoopFinishReason
  text: string
  steps: Step[]
  unusedSupplementCount: number
}

export interface AgentLoopPaused extends StepPaused {
  steps: Step[]
}

export type AgentLoopOutcome = AgentLoopFinished | AgentLoopPaused

export type AgentLoop = (input: TurnInput) => Promise<AgentLoopOutcome>

interface AgentLoopOptions<Tools extends ToolSet> extends TurnInput {
  generate: Generate<Tools>
  getTool: GetTool
  maxSteps: number
  maxConcurrentTools: number
}

// 通知失败只停用本轮订阅，不能影响模型响应和持久化。
function createTextNotifier(onText: TurnControl['onText']): (delta: string) => void {
  function disable(): void {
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

export async function runAgentLoop<Tools extends ToolSet>(
  options: AgentLoopOptions<Tools>,
): Promise<AgentLoopOutcome> {
  const { inputMessages, inbox, maxSteps, record, signal, generate, getTool, resume } = options

  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1)
    throw new RangeError(`maxSteps 必须是正整数`)

  const messages = [...inputMessages]
  const steps: Step[] = resume?.completedSteps.slice() ?? []
  const onText = createTextNotifier(options.onText)

  function closeInbox(): number {
    return (resume?.unusedSupplementCount ?? 0) + inbox.close()
  }

  async function completeStep(core: StepCore, toolCallPlans: ToolCallPlan[]): Promise<Step> {
    const localToolResults = await runLocalTools({
      toolCallPlans,
      maxConcurrentTools: options.maxConcurrentTools,
      getTool,
      signal,
      record,
    })
    return { ...core, localToolResults }
  }

  async function executeStep(stepNo: number): Promise<StepOutcome> {
    const batch = stepNo === 1
      ? undefined
      : inbox.prepareBatch()
    const supplements = batch?.messages ?? []

    await record({ type: 'step-start', stepNo, supplements })

    batch?.confirmIncluded(stepNo)
    messages.push(...supplements)

    const { model, toolCallsToPlan } = await requestModel(messages, generate, signal, onText)
    const toolCallPlans = model.status === 'responded'
      ? await planToolCalls(toolCallsToPlan, model.finishReason, getTool, signal)
      : []

    const pause = toolCallPlans.some(plan => plan.decision.action === 'ask')
      ? {
          unusedSupplementCount: closeInbox(),
        }
      : null

    const turnId = await record({
      type: 'model-end',
      model,
      toolCallPlans,
      pause,
    })

    if (pause) {
      return {
        status: 'paused',
        pause: { type: 'tool-approval', turnId, stepNo },
        unusedSupplementCount: pause.unusedSupplementCount,
      }
    }

    const step = await completeStep({ model, supplements }, toolCallPlans)
    return { status: 'finished', step }
  }

  function finish(reason: AgentLoopFinishReason, text = ''): AgentLoopFinished {
    return {
      status: 'finished',
      unusedSupplementCount: closeInbox(),
      reason,
      text,
      steps,
    }
  }

  if (resume) {
    for (const step of steps)
      messages.push(...step.supplements, ...buildStepMessages(step))

    // 已接手的步骤即使此时取消，也要通过调度器为未执行的调用补齐结果。
    const step = await completeStep(resume.pausedStep, resume.toolCallPlans)
    steps.push(step)
    messages.push(...step.supplements, ...buildStepMessages(step))
    if (signal.aborted)
      return finish('aborted', step.model.text)
  }

  while (steps.length < maxSteps) {
    if (signal.aborted)
      return finish('aborted')

    const outcome = await executeStep(steps.length + 1)
    if (outcome.status === 'paused')
      return { ...outcome, steps }

    const { step } = outcome
    const { model } = step
    steps.push(step)
    messages.push(...buildStepMessages(step))

    if (model.status !== 'responded')
      return finish(model.status, model.text)

    if (signal.aborted)
      return finish('aborted', model.text)

    if (model.finishReason === 'stop' && inbox.pendingCount() > 0) {
      if (steps.length === maxSteps)
        return finish('step-limit', model.text)
      continue
    }

    if (model.finishReason !== 'tool-calls')
      return finish(model.finishReason, model.text)
  }

  return finish('step-limit')
}
