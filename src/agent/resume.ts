import type { StepPause } from './agent-loop.ts'
import type { SessionDefinition, Turn, TurnExecutionContext } from './session.ts'
import type { TurnEnd } from './step-completion.ts'
import type { ResumedTurnRecorder, ResumeTurnContext, StoredToolCall, TurnStarted } from './store.ts'
import type { ToolSessionContext } from './tool-catalog.ts'
import { reconcileCalls } from './reconciliation.ts'
import { decideTurnEnd } from './step-completion.ts'
import { getTurnDetails } from './store.ts'
import { needsReconciliation, recheckToolCalls } from './tool-plan.ts'

interface ResumeOptions {
  context: ResumeTurnContext
  definition: SessionDefinition
  tools: ToolSessionContext
  onStart: TurnStarted
}

type ResumePhase
  = { status: 'unclaimed', calls: StoredToolCall[] }
    | { status: 'claimed', calls: StoredToolCall[], recorder: ResumedTurnRecorder }

function completedTurn(context: ResumeTurnContext, calls: StoredToolCall[], end: TurnEnd): Turn {
  const { snapshot, userMessage, completedSteps, resumeStep } = context
  if (resumeStep.type !== 'tools')
    throw new Error('核对收尾缺少原工具步骤')

  const localToolResults = calls.map(({ toolCallId, toolName, modelVisibleOutput }) => {
    if (!modelVisibleOutput)
      throw new Error('核对收尾缺少模型可见结果')

    return {
      type: 'tool-result' as const,
      toolCallId,
      toolName,
      output: modelVisibleOutput,
    }
  })

  return {
    ...getTurnDetails(snapshot, userMessage),
    status: 'finished',
    ...end,
    steps: [
      ...completedSteps,
      { ...resumeStep.step, localToolResults },
    ],
  }
}

export async function prepareResume(options: ResumeOptions): Promise<TurnExecutionContext | Turn> {
  const { context, tools, definition, onStart } = options
  const { signal } = tools
  const { snapshot, userMessage, completedSteps, resumeStep, unusedSupplementCount } = context

  function paused(pause: StepPause): Turn {
    return {
      ...getTurnDetails(snapshot, userMessage),
      status: 'paused',
      steps: completedSteps,
      unusedSupplementCount,
      pause: { ...pause, sessionId: tools.sessionId },
    }
  }

  // 核对前接手，确保并发请求只有一个能访问外部回执。取消或达到步数上限时可直接结束。
  let phase: ResumePhase = { status: 'unclaimed', calls: context.recordedToolCalls }
  if (phase.calls.some(needsReconciliation)) {
    const getTool = await definition.prepareReconciliation(tools, snapshot)
    signal.throwIfAborted()
    const recorder = await context.claimPausedStep([], onStart)

    const end = decideTurnEnd({
      stepNo: completedSteps.length + 1,
      maxSteps: snapshot.maxSteps,
      reason: 'tool-calls',
      text: '',
      cancelRequested: context.cancelRequested,
      hasPendingSupplements: false,
      unusedSupplementCount,
    })
    const outcome = await reconcileCalls(
      phase.calls,
      getTool,
      recorder,
      signal,
      end,
    )
    if (outcome.status === 'finished')
      return completedTurn(context, outcome.calls, outcome.end)

    signal.throwIfAborted()
    if (outcome.status === 'approval-required')
      return paused(await recorder.pauseForApproval(outcome.ids))

    phase = { status: 'claimed', calls: outcome.calls, recorder }
  }

  if (context.cancelRequested)
    throw new Error('已取消的轮次不能继续执行')

  const { agentLoop, getTool } = await definition.prepareRun({
    ...tools,
    source: { type: 'snapshot', snapshot },
  })
  signal.throwIfAborted()

  const plan = await recheckToolCalls(phase.calls, getTool, signal)
  signal.throwIfAborted()
  if (plan.approvalRequired.length) {
    const pause = phase.status === 'claimed'
      ? await phase.recorder.pauseForApproval(plan.approvalRequired)
      : await context.replacePauseWithApproval(plan.approvalRequired)
    return paused(pause)
  }

  let recorder: ResumedTurnRecorder
  if (phase.status === 'claimed') {
    recorder = phase.recorder
    for (const call of plan.skipped)
      await recorder.record({ type: 'tool-end', outcome: 'skipped', ...call })
  }
  else {
    recorder = await context.claimPausedStep(plan.skipped, onStart)
  }

  return {
    status: 'ready',
    snapshot,
    userMessage,
    history: context.history,
    agentLoop,
    recorder,
    resume: {
      completedSteps,
      unusedSupplementCount,
      resumeStep: resumeStep.type === 'tools'
        ? { ...resumeStep, actions: plan.actions }
        : resumeStep,
    },
  }
}
