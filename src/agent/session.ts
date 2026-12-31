import type { ModelMessage, UserModelMessage } from 'ai'
import type { AgentLoop, AgentLoopFinished, AgentLoopOutcome, AgentLoopPaused, AgentLoopResume, TurnControl, TurnOptions } from './agent-loop.ts'
import type { PausedTurnRef } from './approvals.ts'
import type { Delivery, TurnInbox } from './inbox.ts'
import type { Model, ModelRef } from './model-catalog.ts'
import type { HistoryTurn, SessionStore, TurnDetails, TurnRecorder, TurnSnapshot } from './store.ts'
import type { GetTool } from './tool-catalog.ts'
import PQueue from 'p-queue'
import { createTurnInbox } from './inbox.ts'
import { appendToolResults } from './messages.ts'
import { getTurnDetails } from './store.ts'
import { recheckToolCalls } from './tool-plan.ts'

export interface TurnPause extends PausedTurnRef {
  type: 'tool-approval'
}

export interface FinishedTurnOutcome extends AgentLoopFinished, TurnDetails {}

export interface PausedTurnOutcome extends AgentLoopPaused, TurnDetails {
  pause: TurnPause
}

export type Turn = FinishedTurnOutcome | PausedTurnOutcome

export type SteerOutcome = Delivery | { status: 'not-active' }

export interface TurnHandle {
  result: Promise<Turn>
  steer: (text: string) => Promise<SteerOutcome>
}

type TurnRequest
  = | { type: 'start', prompt: string }
    | { type: 'resume', pauseRef: PausedTurnRef }

interface TurnExecutionOptions {
  request: TurnRequest
  options: TurnOptions
  inbox: TurnInbox
}

interface TurnExecutionContext {
  userMessage: UserModelMessage
  history: HistoryTurn[]
  snapshot: TurnSnapshot
  agentLoop: AgentLoop
  recorder: TurnRecorder
  resume?: AgentLoopResume
}

type RunSource
  = | { type: 'current', model: ModelRef }
    | { type: 'snapshot', snapshot: TurnSnapshot }

export interface PrepareRunOptions {
  sessionId: string
  profileId: string
  signal: AbortSignal
  source: RunSource
}

export interface PreparedRun {
  snapshot: TurnSnapshot
  getTool: GetTool
  agentLoop: AgentLoop
}

export interface SessionDefinition {
  resolveModel: (profileId: string, signal: AbortSignal, model?: Model) => Promise<ModelRef>
  prepareRun: (options: PrepareRunOptions) => Promise<PreparedRun>
}

interface SessionDependencies {
  definition: SessionDefinition
  store: SessionStore
  runtimeSignal: AbortSignal
}

export function createSession({ definition, store, runtimeSignal }: SessionDependencies) {
  const { id, profileId } = store
  const queue = new PQueue({ concurrency: 1 })
  let accepting = true
  let pendingModelChange: Promise<void> | undefined

  function ensureAccepting(): void {
    runtimeSignal.throwIfAborted()
    if (!accepting)
      throw new Error('会话实例已释放，请重新打开')
  }

  async function selectModel(model: Model): Promise<void> {
    ensureAccepting()

    const change = queue.add(async () => {
      runtimeSignal.throwIfAborted()

      const ref = await definition.resolveModel(profileId, runtimeSignal, model)

      runtimeSignal.throwIfAborted()

      return store.setModel(ref)
    })

    pendingModelChange = change

    try {
      await change
    }
    finally {
      if (pendingModelChange === change)
        pendingModelChange = undefined
    }
  }

  function prepareTurnControl({ signal, onText }: TurnOptions): TurnControl {
    const control: TurnControl = {
      signal: signal
        ? AbortSignal.any([runtimeSignal, signal])
        : runtimeSignal,
    }
    if (onText)
      control.onText = onText
    return control
  }

  function buildHistory(turns: HistoryTurn[]): ModelMessage[] {
    return turns.flatMap((turn) => {
      const output = turn.steps.flatMap((step) => {
        const messages = appendToolResults(step.model.messages, step.localToolResults)
        return messages.length
          ? [
              ...step.supplements,
              ...messages,
            ]
          : []
      })

      return output.length
        ? [turn.userMessage, ...output]
        : []
    })
  }

  async function prepareTurnExecution(request: TurnRequest, signal: AbortSignal): Promise<TurnExecutionContext> {
    async function prepareRun(source: RunSource): Promise<PreparedRun> {
      signal.throwIfAborted()
      const run = await definition.prepareRun({
        sessionId: id,
        profileId,
        signal,
        source,
      })
      signal.throwIfAborted()
      return run
    }

    if (request.type === 'start') {
      const { model, history, lastTurnId } = await store.loadStartContext()
      const { snapshot, agentLoop } = await prepareRun({ type: 'current', model })
      const userMessage: UserModelMessage = { role: 'user', content: request.prompt }
      return {
        userMessage,
        history,
        snapshot,
        agentLoop,
        recorder: store.createTurnRecorder(userMessage, snapshot, lastTurnId),
      }
    }

    const context = await store.loadResumeContext(request.pauseRef)
    const { snapshot, agentLoop, getTool } = await prepareRun({ type: 'snapshot', snapshot: context.snapshot })
    const { toolCallPlans, toolCallIdsToSkip } = await recheckToolCalls(context.recordedToolCalls, getTool, signal)
    signal.throwIfAborted()
    const recorder = await context.claimPausedStep(toolCallIdsToSkip)

    return {
      userMessage: context.userMessage,
      history: context.history,
      snapshot,
      agentLoop,
      recorder,
      resume: {
        completedSteps: context.completedSteps,
        pausedStep: context.pausedStep,
        unusedSupplementCount: context.unusedSupplementCount,
        toolCallPlans,
      },
    }
  }

  function createTurn(outcome: AgentLoopOutcome, snapshot: TurnSnapshot, userMessage: UserModelMessage): Turn {
    const details = getTurnDetails(snapshot, userMessage)
    if (outcome.status === 'paused') {
      return {
        ...outcome,
        ...details,
        pause: { ...outcome.pause, sessionId: id },
      }
    }

    return {
      ...outcome,
      ...details,
    }
  }

  async function executeTurn({ request, options, inbox }: TurnExecutionOptions): Promise<Turn> {
    try {
      const control = prepareTurnControl(options)
      control.signal.throwIfAborted()
      inbox.activate(control.signal)

      const context = await prepareTurnExecution(request, control.signal)
      const { userMessage, history, snapshot, agentLoop, recorder, resume } = context
      const outcome = await agentLoop({
        ...control,
        inputMessages: [
          ...buildHistory(history),
          userMessage,
        ],
        inbox,
        record: recorder.record,
        ...(resume && { resume }),
      })

      if (outcome.status === 'finished') {
        await recorder.finish({
          reason: outcome.reason,
          text: outcome.text,
          unusedSupplementCount: outcome.unusedSupplementCount,
        })
      }

      return createTurn(outcome, snapshot, userMessage)
    }
    catch (error) {
      inbox.close()
      throw error
    }
  }

  function recordActivity(): void {
    const at = new Date().toISOString()

    void store.recordActivity(at).catch(() => {
      process.emitWarning('会话活跃时间更新失败，本轮仍会继续')
    })
  }

  function startTurn(prompt: string, options: TurnOptions = {}): TurnHandle {
    ensureAccepting()
    const inbox = createTurnInbox()

    if (!options.signal?.aborted)
      recordActivity()

    async function steer(text: string): Promise<SteerOutcome> {
      const delivery = inbox.tryEnqueue(text)

      if (!delivery)
        return { status: 'not-active' }

      recordActivity()

      return delivery
    }

    // 只依赖提交时排在本轮之前的最后一次切换，后续切换不影响本轮。
    const requiredModelChange = pendingModelChange
    const result = queue.add(async () => {
      runtimeSignal.throwIfAborted()
      if (requiredModelChange) {
        try {
          await requiredModelChange
        }
        catch (cause) {
          throw new Error('模型切换失败，本轮未执行', { cause })
        }
      }

      return executeTurn({
        request: { type: 'start', prompt },
        options,
        inbox,
      })
    })

    return { result, steer }
  }

  async function runTurn(prompt: string, options: TurnOptions = {}): Promise<Turn> {
    return startTurn(prompt, options).result
  }

  function resumeTurn(pauseRef: PausedTurnRef, options: TurnOptions): Promise<Turn> {
    ensureAccepting()
    return queue.add(() => executeTurn({
      request: { type: 'resume', pauseRef },
      options,
      inbox: createTurnInbox(),
    }))
  }

  function dispose(): Promise<void> {
    accepting = false
    return queue.onIdle()
  }

  const session = {
    id,
    profileId,
    startTurn,
    runTurn,
    selectModel,
  }

  return { session, resumeTurn, dispose }
}

export type SessionHandle = ReturnType<typeof createSession>
export type Session = SessionHandle['session']
