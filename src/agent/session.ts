import type { ModelMessage, UserModelMessage } from 'ai'
import type {
  AgentLoop,
  AgentLoopFinished,
  AgentLoopOutcome,
  AgentLoopPaused,
  AgentLoopResume,
  TurnControl,
  TurnOptions,
} from './agent-loop.ts'
import type { Delivery, TurnInbox } from './inbox.ts'
import type { Model, ModelRef } from './model-catalog.ts'
import type { PauseRef } from './pauses.ts'
import type {
  HistoryTurn,
  SessionStore,
  TurnDetails,
  TurnRecorder,
  TurnSnapshot,
  TurnStarted,
} from './store.ts'
import type { GetTool, ToolSessionContext } from './tool-catalog.ts'
import PQueue from 'p-queue'
import { createTurnInbox } from './inbox.ts'
import { appendToolResults } from './messages.ts'
import { prepareResume } from './resume.ts'
import { getTurnDetails } from './store.ts'
import { createToolStateStore } from './tool-catalog.ts'

export interface FinishedTurnOutcome extends AgentLoopFinished, TurnDetails {}

export interface PausedTurnOutcome extends AgentLoopPaused, TurnDetails {
  pause: AgentLoopPaused['pause'] & PauseRef
}

export type Turn = FinishedTurnOutcome | PausedTurnOutcome

export type SteerOutcome = Delivery | { status: 'not-active' }

export interface TurnHandle {
  result: Promise<Turn>
  steer: (text: string) => Promise<SteerOutcome>
}

type TurnRequest
  = | { type: 'start', prompt: string }
    | { type: 'resume', pauseRef: PauseRef }

interface TurnExecutionOptions {
  request: TurnRequest
  options: TurnOptions
  inbox: TurnInbox
}

export interface TurnExecutionContext {
  status: 'ready'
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

export interface PrepareRunOptions extends ToolSessionContext {
  source: RunSource
}

export interface PreparedRun {
  snapshot: TurnSnapshot
  getTool: GetTool
  agentLoop: AgentLoop
}

export interface SessionDefinition {
  resolveModel: (profileId: string, signal: AbortSignal, model?: Model) => Promise<ModelRef>
  prepareReconciliation: (
    context: ToolSessionContext,
    snapshot: TurnSnapshot,
  ) => Promise<GetTool>
  prepareRun: (options: PrepareRunOptions) => Promise<PreparedRun>
}

interface SessionDependencies {
  definition: SessionDefinition
  store: SessionStore
  runtimeSignal: AbortSignal
  setRunning: (turnId: number | null) => void
}

export function createSession({ definition, store, runtimeSignal, setRunning }: SessionDependencies) {
  const { id, profileId } = store
  const getSessionToolState = createToolStateStore()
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

  function toolContext(signal: AbortSignal): ToolSessionContext {
    return {
      sessionId: id,
      profileId,
      signal,
      toolOutputs: store.toolOutputs,
      getSessionToolState,
    }
  }

  async function prepareTurnExecution(
    request: TurnRequest,
    signal: AbortSignal,
    onStart: TurnStarted,
  ): Promise<TurnExecutionContext | Turn> {
    if (request.type === 'resume') {
      const context = await store.loadResumeContext(request.pauseRef)
      signal.throwIfAborted()
      return prepareResume({
        context,
        definition,
        tools: toolContext(signal),
        onStart,
      })
    }

    const { model, history, lastTurnId } = await store.loadStartContext()
    signal.throwIfAborted()
    const { snapshot, agentLoop } = await definition.prepareRun({
      ...toolContext(signal),
      source: { type: 'current', model },
    })
    signal.throwIfAborted()

    const userMessage: UserModelMessage = { role: 'user', content: request.prompt }
    const recorder = store.createTurnRecorder(userMessage, snapshot, lastTurnId, onStart)
    return {
      status: 'ready',
      userMessage,
      history,
      snapshot,
      agentLoop,
      recorder,
    }
  }

  function createTurn(
    outcome: AgentLoopOutcome,
    snapshot: TurnSnapshot,
    userMessage: UserModelMessage,
  ): Turn {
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
    let activeTurnId: number | undefined
    let cancelError: Error | undefined
    let onCancel: (() => void) | undefined

    // 轮次写入或接手成功时立即登记。关闭 Runtime 只中止当前执行。
    const onStart: TurnStarted = (turnId, requestCancellation) => {
      activeTurnId = turnId
      setRunning(turnId)
      if (!options.signal)
        return

      onCancel = () => {
        try {
          requestCancellation()
        }
        catch (cause) {
          cancelError = new Error('无法保存本轮取消请求', { cause })
        }
      }

      if (options.signal.aborted)
        onCancel()
      else
        options.signal.addEventListener('abort', onCancel, { once: true })
    }

    try {
      const control = prepareTurnControl(options)
      control.signal.throwIfAborted()
      inbox.activate(control.signal)

      const context = await prepareTurnExecution(request, control.signal, onStart)
      if (context.status !== 'ready') {
        context.unusedSupplementCount += inbox.close()
        return context
      }

      const { userMessage, history, snapshot, agentLoop, recorder, resume } = context

      const outcome = await agentLoop({
        ...control,
        runtimeSignal,
        inputMessages: [
          ...buildHistory(history),
          userMessage,
        ],
        inbox,
        record: recorder.record,
        ...(resume && { resume }),
      })

      runtimeSignal.throwIfAborted()
      if (cancelError)
        throw cancelError
      if (outcome.status === 'finished') {
        const end = await recorder.finish({
          reason: outcome.reason,
          text: outcome.text,
          unusedSupplementCount: outcome.unusedSupplementCount,
        })
        return createTurn({
          ...outcome,
          ...end,
        }, snapshot, userMessage)
      }

      return createTurn(outcome, snapshot, userMessage)
    }
    catch (error) {
      inbox.close()
      if (activeTurnId !== undefined)
        store.repairInterruptedTurn(activeTurnId)

      throw cancelError ?? error
    }
    finally {
      if (onCancel)
        options.signal?.removeEventListener('abort', onCancel)
      setRunning(null)
    }
  }

  const activityWrites = new Set<Promise<void>>()

  function recordActivity(): void {
    const at = new Date().toISOString()

    const write = store.recordActivity(at).catch(() => {
      process.emitWarning('会话活跃时间更新失败，本轮仍会继续')
    })
    activityWrites.add(write)
    void write.finally(() => activityWrites.delete(write))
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

  function resumeSession(pauseRef: PauseRef, options: TurnOptions): Promise<Turn> {
    ensureAccepting()
    return queue.add(() => executeTurn({
      request: { type: 'resume', pauseRef },
      options,
      inbox: createTurnInbox(),
    }))
  }

  async function dispose(): Promise<void> {
    accepting = false
    await queue.onIdle()
    await Promise.allSettled(activityWrites)
  }

  const session = {
    id,
    profileId,
    startTurn,
    runTurn,
    selectModel,
  }

  return {
    session,
    resumeSession,
    dispose,
  }
}

export type SessionHandle = ReturnType<typeof createSession>
export type Session = SessionHandle['session']
