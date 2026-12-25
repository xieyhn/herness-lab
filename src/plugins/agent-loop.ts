import type { Context } from '@deepseek-ai/cordis'
import type { AgentFactory, AgentHandle, CreateAgentOptions, ResumeAgentOptions } from './agent.ts'
import { advanceInbox, initialInbox } from '../agent-inbox.ts'
import { advanceModelSelection } from '../agent-model.ts'
import { AgentRuntime } from '../agent-runtime.ts'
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

export function apply(ctx: Context) {
  const modelSelections = new SessionProjection(ctx, null, advanceModelSelection)
  const inboxes = new SessionProjection(ctx, initialInbox, advanceInbox)

  const agentDisposers = new Set<() => Promise<void>>()
  const pendingStarts = new Set<Promise<AgentHandle>>()

  let acceptingAgents = true

  async function initializeAgent(
    ownerCtx: Context,
    request: AgentRequest,
  ): Promise<AgentHandle> {
    const { agentOptions = {} } = request.options
    const data = request.mode === 'create'
      ? await ctx.sessionData.create(request.options.sessionId, request.options.meta)
      : await ctx.sessionData.open(request.options.resumeSessionId)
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
      const { session, history } = await ctx.sessions.prepare(data, request.mode)

      ctx.agents.prepareTurnBoundary(session, history)
      modelSelections.prepare(session, history)
      inboxes.prepare(session, history)

      const agent = new AgentRuntime(
        ctx,
        session,
        agentOptions,
        {
          modelSelection: () => modelSelections.stateOf(session),
          inbox: () => inboxes.stateOf(session),
        },
      )

      runtime = agent

      unbindOwner = ownerCtx.effect(
        () => closeOnce,
        `agentLoop.lifecycle(${sessionId})`,
      )

      agentDisposers.add(disposeAgent)

      return await agent.runMaintenance(async (signal) => {
        await data.flush()

        signal.throwIfAborted()

        if (!acceptingAgents)
          throw new Error(`AgentLoop 正在卸载`)

        detachSession = ctx.sessions.enter(session)
        ctx.sessions.announce(session)

        signal.throwIfAborted()

        agent.inbox.restoreInterrupted()

        signal.throwIfAborted()

        detachAgent = ctx.agents.enter(agent)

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
    if (!acceptingAgents)
      throw new Error('AgentLoop 正在卸载')

    const startup = initializeAgent(ownerCtx, request)
    pendingStarts.add(startup)

    try {
      return await startup
    }
    finally {
      pendingStarts.delete(startup)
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

  ctx.effect(() =>
    async () => {
      acceptingAgents = false

      await Promise.allSettled(pendingStarts)
      await Promise.all([...agentDisposers].map(disposeAgent => disposeAgent()))
    }, 'agentLoop.disposeAgents()')

  ctx.effect(
    () => ctx.agents.setFactory(factory),
    'agentLoop.setFactory()',
  )
}
