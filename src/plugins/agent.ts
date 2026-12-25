import type { Context } from '@deepseek-ai/cordis'
import type {
  Agent,
  AgentFactory,
  AgentHandle,
  AgentStartSource,
  CreateAgentOptions,
  ResumeAgentOptions,
} from '../agent/types.ts'
import type { SessionEvent } from '../session/events.ts'
import type { Session } from '../session/session.ts'
import type { TurnBoundary } from '../session/turn-boundary.ts'
import { Service } from '@deepseek-ai/cordis'
import { AgentEvents } from '../agent/events.ts'
import { SessionProjection } from '../session/projection.ts'
import { advanceTurnBoundary, initialTurnBoundary } from '../session/turn-boundary.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    agents: AgentRegistry
  }
}

interface AgentRegistration {
  readonly agent: Agent
  readonly events: AgentEvents
  announcement: 'pending' | 'dispatching' | 'settled'
  detachRequested: boolean
}

export default class AgentRegistry extends Service {
  private readonly agentsBySessionId = new Map<string, AgentRegistration>()
  private readonly turnBoundaries: SessionProjection<TurnBoundary>

  private factory: AgentFactory | undefined

  constructor(ctx: Context) {
    super(ctx, 'agents')

    this.turnBoundaries = new SessionProjection(ctx, initialTurnBoundary, advanceTurnBoundary)
  }

  prepareTurnBoundary(session: Session, history: readonly SessionEvent[]) {
    this.turnBoundaries.prepare(session, history)
  }

  setFactory(factory: AgentFactory) {
    return this.ctx.effect(() => {
      if (this.factory)
        throw new Error(`Agent 工厂已注册`)

      this.factory = factory

      return () => {
        this.factory = undefined
      }
    }, 'agents.setFactory()')
  }

  private requireFactory(): AgentFactory {
    if (!this.factory)
      throw new Error('Agent 工厂尚未注册')

    return this.factory
  }

  async create(options: CreateAgentOptions): Promise<AgentHandle> {
    return this.requireFactory().createAgent(this.ctx, options)
  }

  async resume(options: ResumeAgentOptions): Promise<AgentHandle> {
    return this.requireFactory().resume(this.ctx, options)
  }

  private detach(entry: AgentRegistration) {
    const { announcement } = entry
    const { sessionId } = entry.agent

    if (this.agentsBySessionId.get(sessionId) !== entry)
      return

    if (announcement === 'dispatching') {
      entry.detachRequested = true
      return
    }

    this.agentsBySessionId.delete(sessionId)

    if (announcement === 'settled')
      entry.events.disposed()
  }

  enter(agent: Agent): () => void {
    const { sessionId } = agent

    if (sessionId !== agent.session.id)
      throw new Error(`Agent ${sessionId} 与会话 ${agent.session.id} 不匹配`)

    if (this.agentsBySessionId.has(sessionId))
      throw new Error(`会话 ${sessionId} 已有活跃的 Agent`)

    const entry: AgentRegistration = {
      agent,
      events: new AgentEvents(this.ctx, agent),
      announcement: 'pending',
      detachRequested: false,
    }
    this.agentsBySessionId.set(sessionId, entry)

    return () => this.detach(entry)
  }

  async announce(
    agent: Agent,
    source: AgentStartSource,
    signal: AbortSignal,
  ) {
    const entry = this.agentsBySessionId.get(agent.sessionId)

    if (entry?.agent !== agent)
      throw new Error(`Agent ${agent.sessionId} 未登记`)

    if (entry.announcement !== 'pending')
      throw new Error(`Agent ${agent.sessionId} 已开始发布`)

    entry.announcement = 'dispatching'

    try {
      await entry.events.created(source, signal)
    }
    finally {
      entry.announcement = 'settled'

      if (entry.detachRequested)
        this.detach(entry)
    }
  }

  get(sessionId: string): Agent | undefined {
    return this.agentsBySessionId.get(sessionId)?.agent
  }

  list(): Agent[] {
    return Array.from(this.agentsBySessionId.values(), entry => entry.agent)
  }

  turnBoundaryOf(session: Session): TurnBoundary {
    return this.turnBoundaries.stateOf(session)
  }
}
