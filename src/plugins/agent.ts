import type { Context } from '@deepseek-ai/cordis'
import type { AgentInbox } from '../agent-inbox.ts'
import type { AgentModel, AgentOptions } from '../agent-model.ts'
import type { SessionEvent, SessionHeaderMeta } from '../session-data.ts'
import type { Session } from '../session.ts'
import type { TurnBoundary } from '../turn-boundary.ts'
import type { UserMessage } from '../user-message.ts'
import { Service } from '@deepseek-ai/cordis'
import { SessionProjection } from '../session-projection.ts'
import { advanceTurnBoundary, initialTurnBoundary } from '../turn-boundary.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    agents: AgentRegistry
  }

  interface Events {
    'agent/inbox/inserted': (
      payload: {
        agent: Agent
        message: UserMessage
      },
    ) => void
    'agent/inbox/claimed': (
      payload: {
        agent: Agent
        message: UserMessage
        turn: number
      },
    ) => void
    'agent/inbox/discarded': (
      payload: {
        agent: Agent
        message: UserMessage
      },
    ) => void
  }
}

export interface CreateAgentOptions {
  sessionId: string
  meta?: SessionHeaderMeta
  agentOptions?: AgentOptions
}

export interface ResumeAgentOptions {
  resumeSessionId: string
  agentOptions?: AgentOptions
}

export interface Agent {
  readonly sessionId: string
  readonly session: Session

  readonly options: AgentOptions
  readonly model: AgentModel
  readonly inbox: AgentInbox

  getPersonaPrefix: () => string
  runMaintenance: <T>(task: (signal: AbortSignal) => Promise<T>) => Promise<T>
  whenIdle: () => Promise<void>
}

export interface AgentHandle {
  readonly agent: Agent
  dispose: () => Promise<void>
}

export interface AgentFactory {
  createAgent: (
    ownerCtx: Context,
    options: CreateAgentOptions,
  ) => Promise<AgentHandle>

  resume: (
    ownerCtx: Context,
    options: ResumeAgentOptions,
  ) => Promise<AgentHandle>
}

export default class AgentRegistry extends Service {
  private readonly agentsBySessionId = new Map<string, { agent: Agent }>()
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

  enter(agent: Agent): () => void {
    const { sessionId } = agent

    if (this.agentsBySessionId.has(sessionId))
      throw new Error(`会话 ${sessionId} 已有活跃的 Agent`)

    const entry = { agent }
    this.agentsBySessionId.set(sessionId, entry)

    return () => {
      if (this.agentsBySessionId.get(sessionId) === entry)
        this.agentsBySessionId.delete(sessionId)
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
