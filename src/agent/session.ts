import type { ModelMessage, UserModelMessage } from 'ai'
import type { AgentLoop, AgentLoopResult, TurnControl } from './agent-loop.ts'
import type { TurnInbox } from './inbox.ts'
import type { Model, ModelRef } from './model-catalog.ts'
import type { HistoryTurn, SessionStore, TurnSnapshot } from './store.ts'
import PQueue from 'p-queue'
import { createTurnInbox } from './inbox.ts'

export type Turn = AgentLoopResult & TurnSnapshot & {
  userMessage: UserModelMessage
  unusedSupplementCount: number
}

interface TurnRequest {
  prompt: string
  options: Partial<TurnControl>
  inbox: TurnInbox
}

export interface SessionDefinition {
  resolveModel: (profileId: string, signal: AbortSignal, model?: Model) => Promise<ModelRef>

  prepareRun: (request: {
    sessionId: string
    profileId: string
    model: ModelRef
    signal: AbortSignal
  }) => Promise<{
    snapshot: TurnSnapshot
    agentLoop: AgentLoop
  }>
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

  function ensureAccepting() {
    runtimeSignal.throwIfAborted()
    if (!accepting)
      throw new Error('会话实例已释放，请重新打开')
  }

  async function selectModel(model: Model) {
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

  function prepareTurnControl(options: Partial<TurnControl>): TurnControl {
    const signal = options.signal
      ? AbortSignal.any([runtimeSignal, options.signal])
      : runtimeSignal

    return { ...options, signal }
  }

  function buildHistory(turns: HistoryTurn[]): ModelMessage[] {
    return turns.flatMap((turn) => {
      const output = turn.steps.flatMap((step) => {
        if (!step.outputMessages.length)
          return []

        return [
          ...step.supplements,
          ...step.outputMessages,
        ]
      })

      return output.length
        ? [turn.userMessage, ...output]
        : []
    })
  }

  async function executeTurn({ prompt, options, inbox }: TurnRequest): Promise<Turn> {
    try {
      const control = prepareTurnControl(options)
      inbox.activate(control.signal)

      const { model, history, lastTurnId } = await store.loadTurnContext()
      control.signal.throwIfAborted()

      const userMessage: UserModelMessage = { role: 'user', content: prompt }
      const inputMessages = buildHistory(history)
      inputMessages.push(userMessage)

      const { snapshot, agentLoop } = await definition.prepareRun({
        sessionId: id,
        profileId,
        model,
        signal: control.signal,
      })

      control.signal.throwIfAborted()

      const { record, finish } = store.prepareTurn(userMessage, snapshot, lastTurnId)
      const result = await agentLoop({
        ...control,
        inputMessages,
        inbox,
        record,
      })

      const unusedSupplementCount = inbox.close()
      await finish({
        reason: result.reason,
        text: result.text,
        unusedSupplementCount,
      })

      return {
        ...result,
        ...snapshot,
        userMessage,
        unusedSupplementCount,
      }
    }
    catch (error) {
      inbox.close()
      throw error
    }
  }

  function recordActivity() {
    const at = new Date().toISOString()

    void store.recordActivity(at).catch(() => {
      process.emitWarning('会话活跃时间更新失败，本轮仍会继续')
    })
  }

  function startTurn(prompt: string, options: Partial<TurnControl> = {}) {
    ensureAccepting()
    const inbox = createTurnInbox()

    if (!options.signal?.aborted)
      recordActivity()

    async function steer(text: string) {
      const delivery = inbox.tryEnqueue(text)

      if (!delivery)
        return { status: 'not-active' as const }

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

      return executeTurn({ prompt, options, inbox })
    })

    return { result, steer }
  }

  async function runTurn(prompt: string, options: Partial<TurnControl> = {}) {
    return startTurn(prompt, options).result
  }

  function dispose() {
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

  return { session, dispose }
}

export type Session = ReturnType<typeof createSession>['session']
