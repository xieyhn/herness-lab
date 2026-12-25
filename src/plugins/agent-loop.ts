import type { Context } from '@deepseek-ai/cordis'
import type { AgentFactory, AgentHandle, CreateAgentOptions, ResumeAgentOptions } from './agent.ts'
import { advanceInbox, initialInbox } from '../agent-inbox.ts'
import { advanceModelSelection } from '../agent-model.ts'
import { AgentRuntime } from '../agent-runtime.ts'
import { waitForStartupStep, watchAgentStartup } from '../agent-startup.ts'
import { SessionProjection } from '../session-projection.ts'

type AgentRequest
  = | {
    mode: 'create'
    options: CreateAgentOptions
  }
  | {
    mode: 'restore'
    options: ResumeAgentOptions
  }

export const inject = [
  'agents',
  'sessions',
  'sessionData',
  'personaPrefix',
]

export function apply(loopCtx: Context) {
  const modelSelections = new SessionProjection(loopCtx, null, advanceModelSelection)
  const inboxes = new SessionProjection(loopCtx, initialInbox, advanceInbox)

  const agentDisposers = new Set<() => Promise<void>>()
  const pendingStarts = new Set<Promise<AgentHandle>>()

  const loopLifetime = new AbortController()

  async function initializeAgent(
    ownerCtx: Context,
    request: AgentRequest,
    startup: ReturnType<typeof watchAgentStartup>,
  ): Promise<AgentHandle> {
    const { agentOptions = {}, setup } = request.options

    const data = await waitForStartupStep(
      startup.signal,
      () => request.mode === 'create'
        ? loopCtx.sessionData.create(request.options.sessionId, request.options.meta)
        : loopCtx.sessionData.open(request.options.resumeSessionId),
      async (lateData) => {
        try {
          await lateData.close()
        }
        catch (error) {
          loopCtx.logger.warn(`取消启动后关闭会话 ${lateData.header.id} 失败`, error)
        }
      },
    )

    const sessionId = data.header.id

    let detachSession: (() => void) | undefined
    let detachAgent: (() => void) | undefined
    let unbindOwner: (() => Promise<void>) | undefined
    let runtime: AgentRuntime | undefined
    let closePromise: Promise<void> | undefined

    async function closeResources() {
      try {
        await runtime?.shutdown()
      }
      finally {
        try {
          await data.close()
        }
        finally {
          detachAgent?.()
          detachSession?.()
          agentDisposers.delete(disposeAgent)
        }
      }
    }

    function closeOnce() {
      if (closePromise)
        return closePromise

      const done = Promise.withResolvers<void>()

      closePromise = done.promise

      closeResources().then(done.resolve, done.reject)

      return closePromise
    }

    async function disposeAgent() {
      try {
        await closeOnce()
      }
      finally {
        await unbindOwner?.()
      }
    }

    try {
      const { session, history } = await waitForStartupStep(
        startup.signal,
        () => loopCtx.sessions.prepare(data, request.mode, startup.signal),
      )

      startup.signal.throwIfAborted()

      loopCtx.agents.prepareTurnBoundary(session, history)
      modelSelections.prepare(session, history)
      inboxes.prepare(session, history)

      const agent = new AgentRuntime(
        loopCtx,
        session,
        agentOptions,
        {
          modelSelection: () => modelSelections.stateOf(session),
          inbox: () => inboxes.stateOf(session),
        },
      )

      runtime = agent

      unbindOwner = ownerCtx.effect(
        () => loopCtx.effect(function* () {
          yield agent.scope.rawDispose
          yield closeOnce
        }, `agentLoop.scope(${sessionId})`),
        `agentLoop.lifecycle(${sessionId})`,
      )

      agentDisposers.add(disposeAgent)

      return await agent.runMaintenance(async (maintenanceSignal) => {
        const signal = AbortSignal.any([
          maintenanceSignal,
          startup.signal,
        ])

        signal.throwIfAborted()

        await data.flush()

        signal.throwIfAborted()

        detachSession = agent.ctx.sessions.enter(session)
        agent.ctx.sessions.announce(session)

        signal.throwIfAborted()

        agent.inbox.restoreInterrupted()

        signal.throwIfAborted()

        if (setup) {
          const setupCommit = await waitForStartupStep(
            signal,
            () => setup(agent.ctx, agent),
          )

          signal.throwIfAborted()

          setupCommit?.commit()

          signal.throwIfAborted()
        }

        detachAgent = loopCtx.agents.enter(agent)

        const source = request.mode === 'create'
          ? 'startup'
          : 'resume'

        await loopCtx.agents.announce(agent, source, signal)

        signal.throwIfAborted()

        startup.stopWatching()

        return {
          agent,
          dispose: disposeAgent,
        }
      })
    }
    catch (error) {
      try {
        await disposeAgent()
      }
      catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          '启动 Agent 和回滚均失败',
        )
      }
      throw error
    }
  }

  async function startAgent(ownerCtx: Context, request: AgentRequest) {
    loopLifetime.signal.throwIfAborted()

    const startup = watchAgentStartup(
      ownerCtx,
      loopLifetime.signal,
      request.options.signal,
    )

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
    createAgent(ownerCtx, options) {
      return startAgent(ownerCtx, {
        mode: 'create',
        options,
      })
    },

    resume(ownerCtx, options) {
      return startAgent(ownerCtx, {
        mode: 'restore',
        options,
      })
    },
  }

  loopCtx.effect(() =>
    async () => {
      loopLifetime.abort(new Error('AgentLoop 正在卸载'))

      const results = await Promise.allSettled([
        Promise.allSettled(pendingStarts),
        ...Array.from(agentDisposers, disposeAgent => disposeAgent()),
      ])

      const failures = results
        .filter(result => result.status === 'rejected')
        .map(result => result.reason)

      if (failures.length)
        throw new AggregateError(failures, 'AgentLoop 清理失败')
    }, 'agentLoop.disposeAgents()')

  loopCtx.effect(
    () => loopCtx.agents.setFactory(factory),
    'agentLoop.setFactory()',
  )
}
