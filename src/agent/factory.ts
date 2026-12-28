import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '../session/events.ts'
import type { Session } from '../session/session.ts'
import type { SessionData, SessionMode } from '../session/types.ts'
import type { AgentFactory, AgentHandle, AgentOptions, AgentStartOptions } from './types.ts'
import { SessionProjection } from '../session/projection.ts'
import { advanceInbox, initialInbox } from './inbox.ts'
import { AgentLifecycle } from './lifecycle.ts'
import { advanceModelSelection } from './model.ts'
import { AgentRuntime } from './runtime.ts'
import { waitForStartupStep, watchAgentStartup } from './startup.ts'

const DEFAULT_MAX_STEPS_PER_TURN = 4
const DEFAULT_MAX_PARALLEL_TOOL_CALLS = 2
const DEFAULT_CONTEXT_LIMIT_TOKENS = 8192
const DEFAULT_HEADROOM_TOKENS = 256

interface StartRequest extends AgentStartOptions {
  mode: SessionMode
  acquireData: () => Promise<SessionData>
}

type Startup = ReturnType<typeof watchAgentStartup>

export function createAgentFactory(loopCtx: Context) {
  const modelSelections = new SessionProjection(loopCtx, null, advanceModelSelection)
  const inboxes = new SessionProjection(loopCtx, initialInbox, advanceInbox)
  const active = new Set<AgentLifecycle>()
  const pendingStarts = new Set<Promise<AgentHandle>>()
  const loopLifetime = new AbortController()

  async function releaseLateData(data: SessionData) {
    try {
      await data.close()
    }
    catch (error) {
      loopCtx.logger.warn(`取消启动后关闭会话 ${data.header.id} 失败`, error)
    }
  }

  function createRuntime(session: Session, history: readonly SessionEvent[], options: AgentOptions) {
    loopCtx.agents.prepareTurnBoundary(session, history)
    loopCtx.agentPresets.prepare(session, history)

    modelSelections.prepare(session, history)
    inboxes.prepare(session, history)

    return new AgentRuntime(loopCtx, session, options, {
      modelSelection: () => modelSelections.stateOf(session),
      inbox: () => inboxes.stateOf(session),
    })
  }

  async function initializeAgent(
    ownerCtx: Context,
    request: StartRequest,
    startup: Startup,
  ): Promise<AgentHandle> {
    const agentOptions: AgentOptions = {
      maxStepsPerTurn: DEFAULT_MAX_STEPS_PER_TURN,
      maxParallelToolCalls: DEFAULT_MAX_PARALLEL_TOOL_CALLS,
      contextLimitTokens: DEFAULT_CONTEXT_LIMIT_TOKENS,
      headroomTokens: DEFAULT_HEADROOM_TOKENS,
      ...request.agentOptions,
    }

    for (const key of ['maxStepsPerTurn', 'maxParallelToolCalls', 'contextLimitTokens'] as const) {
      const value = agentOptions[key]

      if (!Number.isSafeInteger(value) || value < 1)
        throw new RangeError(`${key} 必须是正安全整数`)
    }

    const { headroomTokens, maxTokens, toolResultPageChars } = agentOptions

    if (!Number.isSafeInteger(headroomTokens) || headroomTokens < 0)
      throw new RangeError('headroomTokens 必须是非负安全整数')

    if (maxTokens !== undefined && (!Number.isSafeInteger(maxTokens) || maxTokens < 1))
      throw new RangeError('maxTokens 必须是正安全整数')

    if (toolResultPageChars !== undefined && (!Number.isSafeInteger(toolResultPageChars) || toolResultPageChars < 1))
      throw new RangeError('toolResultPageChars 必须是正安全整数')

    if (agentOptions.autoCompaction) {
      const { thresholdRatio, retainTokens, pruneKeepChars } = agentOptions.autoCompaction

      if (!(thresholdRatio > 0 && thresholdRatio <= 1))
        throw new RangeError('thresholdRatio 必须大于 0 且不超过 1')

      if (!Number.isSafeInteger(retainTokens) || retainTokens < 1)
        throw new RangeError('retainTokens 必须是正安全整数')

      if (pruneKeepChars !== undefined && (!Number.isSafeInteger(pruneKeepChars) || pruneKeepChars < 2))
        throw new RangeError('pruneKeepChars 必须是至少为 2 的安全整数')
    }

    const data = await waitForStartupStep(startup.signal, request.acquireData, releaseLateData)
    const lifecycle = new AgentLifecycle(loopCtx, data, active)

    try {
      const { session, history } = await waitForStartupStep(
        startup.signal,
        () => loopCtx.sessions.prepare(data, request.mode, startup.signal),
      )
      startup.signal.throwIfAborted()

      const agent = createRuntime(session, history, agentOptions)
      lifecycle.bind(ownerCtx, agent)

      return await agent.runMaintenance(async (maintenanceSignal) => {
        const signal = AbortSignal.any([maintenanceSignal, startup.signal])
        signal.throwIfAborted()
        await data.flush()
        signal.throwIfAborted()

        lifecycle.publishSession(agent)
        signal.throwIfAborted()
        agent.inbox.restoreInterrupted()
        signal.throwIfAborted()

        const { setup } = request
        if (setup) {
          const prepared = await waitForStartupStep(signal, () => setup(agent.ctx, agent))
          signal.throwIfAborted()
          prepared?.commit()
          signal.throwIfAborted()
        }

        const source = request.mode === 'create'
          ? 'startup'
          : 'resume'
        await lifecycle.publishAgent(agent, source, signal)
        signal.throwIfAborted()
        startup.stopWatching()

        return { agent, dispose: lifecycle.dispose }
      })
    }
    catch (error) {
      try {
        await lifecycle.dispose()
      }
      catch (cleanupError) {
        throw new AggregateError([error, cleanupError], '启动 Agent 和回滚均失败')
      }
      throw error
    }
  }

  async function startAgent(ownerCtx: Context, request: StartRequest) {
    loopLifetime.signal.throwIfAborted()

    const startup = watchAgentStartup(ownerCtx, loopLifetime.signal, request.signal)
    const pending = initializeAgent(ownerCtx, request, startup)
    pendingStarts.add(pending)

    try {
      return await pending
    }
    finally {
      pendingStarts.delete(pending)
      startup.stopWatching()
      await startup.unbindOwner()
    }
  }

  const factory: AgentFactory = {
    createAgent(ownerCtx, { sessionId, meta, seed, ...options }) {
      // 延迟执行存储操作前，固定调用当下的会话身份和目录。
      const sessionMeta = meta && { ...meta }

      return startAgent(ownerCtx, {
        ...options,
        mode: 'create',
        acquireData: () => loopCtx.sessionData.create(sessionId, sessionMeta, seed),
      })
    },

    resume(ownerCtx, { resumeSessionId, ...options }) {
      return startAgent(ownerCtx, {
        ...options,
        mode: 'restore',
        acquireData: () => loopCtx.sessionData.open(resumeSessionId),
      })
    },
  }

  async function shutdown() {
    loopLifetime.abort(new Error('AgentLoop 正在卸载'))

    const results = await Promise.allSettled([
      Promise.allSettled(pendingStarts),
      ...Array.from(active, lifecycle => lifecycle.dispose()),
    ])

    const failures = results
      .filter(result => result.status === 'rejected')
      .map(result => result.reason)

    if (failures.length)
      throw new AggregateError(failures, 'AgentLoop 清理失败')
  }

  return { factory, shutdown }
}
