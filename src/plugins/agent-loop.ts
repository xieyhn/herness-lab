import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentFactory, AgentHandle, CreateAgentOptions, ResumeAgentOptions } from './agent.ts'
import { advanceInbox, AgentInbox, initialInbox } from '../agent-inbox.ts'
import { advanceModelSelection, AgentModel } from '../agent-model.ts'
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
  const personaPrefix = ctx.personaPrefix
  const modelSelections = new SessionProjection(ctx, null, advanceModelSelection)
  const inboxes = new SessionProjection(ctx, initialInbox, advanceInbox)

  const agentDisposers = new Set<() => Promise<void>>()
  const pendingStarts = new Set<Promise<AgentHandle>>()

  let acceptingAgents = true

  function notifyInbox(send: () => void) {
    try {
      send()
    }
    catch (error) {
      ctx.logger.warn(`Inbox 通知失败`, error)
    }
  }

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

    let closePromise: Promise<void> | undefined

    async function closeResources() {
      try {
        await data.close()
      }
      finally {
        detachAgent?.()
        detachSession?.()
        agentDisposers.delete(disposeAgent)
      }
    }

    function closeOnce() {
      return closePromise ??= closeResources()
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

      await data.flush()
      ctx.agents.prepareTurnBoundary(session, history)
      modelSelections.prepare(session, history)
      inboxes.prepare(session, history)

      const agent: Agent = {
        session,

        options: agentOptions,

        model: new AgentModel(
          agentOptions,
          session,
          () => modelSelections.stateOf(session),
        ),

        inbox: new AgentInbox(
          session,
          () => inboxes.stateOf(session),
          {
            inserted: message => notifyInbox(() => {
              ctx.emit('agent/inbox/inserted', {
                agent,
                message,
              })
            }),

            claimed: (message, turn) => notifyInbox(() => {
              ctx.emit('agent/inbox/claimed', {
                agent,
                message,
                turn,
              })
            }),

            discarded: message => notifyInbox(() => {
              ctx.emit('agent/inbox/discarded', {
                agent,
                message,
              })
            }),
          },
        ),

        get sessionId() {
          return session.id
        },

        getPersonaPrefix: () => personaPrefix,
      }

      if (!acceptingAgents)
        throw new Error(`AgentLoop 正在卸载`)

      unbindOwner = ownerCtx.effect(
        () => closeOnce,
        `agentLoop.lifecycle(${sessionId})`,
      )

      agentDisposers.add(disposeAgent)

      detachSession = ctx.sessions.enter(session)
      ctx.sessions.announce(session)

      agent.inbox.restoreInterrupted()

      detachAgent = ctx.agents.enter(agent)

      return {
        agent,
        dispose: disposeAgent,
      }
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
