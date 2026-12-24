import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentFactory, AgentHandle, CreateAgentOptions } from './agent.ts'
import { advanceInbox, AgentInbox, initialInbox } from '../agent-inbox.ts'
import { advanceModelSelection, AgentModel } from '../agent-model.ts'
import { SessionProjection } from '../session-projection.ts'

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
  const pendingCreations = new Set<Promise<AgentHandle>>()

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
    { sessionId, meta, agentOptions = {} }: CreateAgentOptions,
  ): Promise<AgentHandle> {
    const data = await ctx.sessionData.create(sessionId, meta)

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
      const session = ctx.sessions.prepare(data)
      const history = await session.readEvents()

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

      await data.flush()

      if (!acceptingAgents)
        throw new Error(`AgentLoop 正在卸载`)

      unbindOwner = ownerCtx.effect(
        () => closeOnce,
        `agentLoop.lifecycle(${sessionId})`,
      )

      agentDisposers.add(disposeAgent)
      detachSession = ctx.sessions.enter(session)
      ctx.sessions.announce(session)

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
          '创建 Agent 和回滚均失败',
        )
      }
      throw error
    }
  }

  const factory: AgentFactory = {
    async createAgent(ownerCtx, options) {
      if (!acceptingAgents)
        throw new Error('AgentLoop 正在卸载')

      const creation = initializeAgent(ownerCtx, options)

      pendingCreations.add(creation)

      try {
        return await creation
      }
      finally {
        pendingCreations.delete(creation)
      }
    },
  }

  ctx.effect(() =>
    async () => {
      acceptingAgents = false

      await Promise.allSettled(pendingCreations)
      await Promise.all([...agentDisposers].map(disposeAgent => disposeAgent()))
    }, 'agentLoop.disposeAgents()')

  ctx.effect(
    () => ctx.agents.setFactory(factory),
    'agentLoop.setFactory()',
  )
}
