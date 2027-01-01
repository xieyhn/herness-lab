import type { ModelMessage, ToolResultPart, ToolSet, UserModelMessage } from 'ai'
import type { TurnInbox } from './inbox.ts'
import type { Generate, ModelCall, ModelCallResponded } from './model-request.ts'
import type { TurnEnd } from './step-completion.ts'
import type { RecordProgress } from './store.ts'
import type { GetTool } from './tool-catalog.ts'
import type { ToolAction } from './tool-plan.ts'
import { randomUUID } from 'node:crypto'
import { buildStepMessages } from './messages.ts'
import { requestModel } from './model-request.ts'
import { decideTurnEnd } from './step-completion.ts'
import { planExecution, planToolCalls } from './tool-plan.ts'
import { runLocalTools } from './tools.ts'

export interface TurnOptions {
  signal?: AbortSignal
  onText?: (delta: string) => void
}

export interface TurnControl extends TurnOptions {
  signal: AbortSignal
}

export interface AgentLoopResume {
  completedSteps: Step[]
  resumeStep: ResumeStep
  unusedSupplementCount: number
}

interface TurnInput extends TurnControl {
  runtimeSignal: AbortSignal
  inputMessages: ModelMessage[]
  inbox: TurnInbox
  record: RecordProgress
  resume?: AgentLoopResume
}

export interface Step {
  supplements: UserModelMessage[]
  model: ModelCall
  localToolResults: ToolResultPart[]
}

interface ToolCallResponse extends ModelCallResponded {
  finishReason: 'tool-calls'
}

export interface PausedStep {
  supplements: UserModelMessage[]
  model: ToolCallResponse
}

export interface ModelRetry {
  type: 'retry-model'
  supplements: UserModelMessage[]
}

export type ResumeStep = ModelRetry | { type: 'tools', step: PausedStep, actions: ToolAction[] }

type StepExecution = { type: 'new' } | ResumeStep

export interface StepPause {
  reason: 'tool-approval'
  pauseId: string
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

export interface AgentLoopFinished extends TurnEnd {
  status: 'finished'
  steps: Step[]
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
  const {
    inputMessages,
    inbox,
    maxSteps,
    record,
    signal,
    runtimeSignal,
    generate,
    getTool,
    resume,
  } = options

  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1)
    throw new RangeError(`maxSteps 必须是正整数`)

  const messages = [...inputMessages]
  const steps: Step[] = []
  const onText = createTextNotifier(options.onText)
  let unusedSupplementCount = resume?.unusedSupplementCount ?? 0

  // 先前暂停时丢弃的补充不参与本次是否继续的判断。
  let pendingAtLimit = false

  function appendCompletedStep(step: Step): void {
    steps.push(step)
    messages.push(...buildStepMessages(step))
  }

  function resolveToolResults(actions: ToolAction[]): Promise<ToolResultPart[]> {
    return runLocalTools({
      actions,
      maxConcurrentTools: options.maxConcurrentTools,
      getTool,
      signal,
      runtimeSignal,
      record,
    })
  }

  async function executeStep(stepNo: number, execution: StepExecution): Promise<StepOutcome> {
    switch (execution.type) {
      case 'new': {
        const batch = stepNo > 1
          ? inbox.prepareBatch()
          : undefined
        const supplements = batch?.messages ?? []

        await record({
          type: 'step-start',
          stepNo,
          supplements,
          inputCount: messages.length + supplements.length,
        })
        batch?.confirmIncluded(stepNo)

        return executeModelStep(stepNo, supplements)
      }

      case 'retry-model':
        return executeModelStep(stepNo, execution.supplements)

      case 'tools':
        return resumeToolStep(execution.step, execution.actions)
    }
  }

  async function resumeToolStep(step: PausedStep, actions: ToolAction[]): Promise<StepFinished> {
    const localToolResults = await resolveToolResults(actions)

    return {
      status: 'finished',
      step: { ...step, localToolResults },
    }
  }

  async function executeModelStep(
    stepNo: number,
    supplements: UserModelMessage[],
  ): Promise<StepOutcome> {
    const requestMessages = supplements.length
      ? messages.concat(supplements)
      : messages

    const { model, toolCallsToPlan } = await requestModel(
      requestMessages,
      generate,
      signal,
      onText,
      record,
    )

    runtimeSignal.throwIfAborted()
    const toolCallPlans = model.status === 'responded' && toolCallsToPlan.length > 0
      ? await planToolCalls(toolCallsToPlan, model.finishReason, getTool, signal)
      : []

    runtimeSignal.throwIfAborted()
    const pauseId = toolCallPlans.some(plan => plan.decision.action === 'ask')
      ? randomUUID()
      : null

    if (pauseId || stepNo === maxSteps) {
      const unused = inbox.close()
      unusedSupplementCount += unused
      pendingAtLimit = stepNo === maxSteps && unused > 0
        && model.status === 'responded' && model.finishReason === 'stop'
    }

    const turnId = await record({
      type: 'model-end',
      model,
      toolCallPlans,
      pauseId,
      unusedSupplementCount,
      hasPendingSupplements: pendingAtLimit,
    })

    if (pauseId) {
      return {
        status: 'paused',
        pause: {
          reason: 'tool-approval',
          pauseId,
          turnId,
          stepNo,
        },
        unusedSupplementCount,
      }
    }

    runtimeSignal.throwIfAborted()
    const localToolResults = toolCallPlans.length
      ? await resolveToolResults(toolCallPlans.map(planExecution))
      : []

    return {
      status: 'finished',
      step: { model, supplements, localToolResults },
    }
  }

  for (const step of resume?.completedSteps ?? [])
    appendCompletedStep(step)

  let execution: StepExecution = resume?.resumeStep ?? { type: 'new' }

  while (steps.length < maxSteps) {
    // 已接手的步骤需要保存取消结果，只有新步骤可以直接退出。
    if (signal.aborted && execution.type === 'new') {
      return {
        status: 'finished',
        reason: 'aborted',
        text: '',
        unusedSupplementCount: unusedSupplementCount + inbox.close(),
        steps,
      }
    }

    const outcome = await executeStep(steps.length + 1, execution)
    if (outcome.status === 'paused')
      return { ...outcome, steps }

    const { step } = outcome
    const { model } = step
    appendCompletedStep(step)
    execution = { type: 'new' }

    const pendingCount = inbox.pendingCount()
    const end = decideTurnEnd({
      stepNo: steps.length,
      maxSteps,
      reason: model.status === 'responded'
        ? model.finishReason
        : model.status,
      text: model.text,
      cancelRequested: signal.aborted,
      hasPendingSupplements: pendingAtLimit || pendingCount > 0,
      unusedSupplementCount: unusedSupplementCount + pendingCount,
    })
    if (end) {
      inbox.close()
      return { status: 'finished', ...end, steps }
    }
  }

  throw new Error('待恢复的步骤超出原轮次上限')
}
