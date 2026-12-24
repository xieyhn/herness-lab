import type { Context } from '@deepseek-ai/cordis'
import type { AgentModel, AgentOptions } from '../agent-model.ts'
import type { SessionHeaderMeta } from '../session-data.ts'
import type { Session } from '../session.ts'
import type { TurnBoundary } from '../turn-boundary.ts'
import { Service } from '@deepseek-ai/cordis'
import { advanceTurnBoundary, initialTurnBoundary } from '../turn-boundary.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    agents: AgentRegistry
  }
}

export interface CreateAgentOptions {
  sessionId: string
  meta?: SessionHeaderMeta
  agentOptions?: AgentOptions
}

export interface Agent {
  readonly sessionId: string
  readonly session: Session

  readonly options: AgentOptions
  readonly model: AgentModel

  getPersonaPrefix: () => string
}

export interface AgentHandle {
  readonly agent: Agent
  dispose: () => Promise<void>
}

export interface AgentFactory {
  createAgent: (ownerCtx: Context, options: CreateAgentOptions) => Promise<AgentHandle>
}

export default class AgentRegistry extends Service {
  private readonly agentsBySessionId = new Map<string, { agent: Agent }>()
  private readonly turnBoundaries = new WeakMap<Session, TurnBoundary>()

  private factory: AgentFactory | undefined

  constructor(ctx: Context) {
    super(ctx, 'agents')

    ctx.on('session/event', (session, event) => {
      const current = this.turnBoundaries.get(session)

      if (current === undefined)
        return

      const next = advanceTurnBoundary(current, event)

      if (next !== current)
        this.turnBoundaries.set(session, next)
    }, { prepend: true })
  }

  async prepareTurnBoundary(session: Session): Promise<void> {
    if (this.turnBoundaries.has(session))
      return

    const events = await session.readEvents()

    const boundary = events.reduce(advanceTurnBoundary, initialTurnBoundary)

    this.turnBoundaries.set(session, boundary)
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

  async create(options: CreateAgentOptions): Promise<AgentHandle> {
    if (!this.factory)
      throw new Error('Agent 工厂尚未注册')

    return this.factory.createAgent(this.ctx, options)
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
    const boundary = this.turnBoundaries.get(session)

    if (boundary === undefined)
      throw new Error(`会话 ${session.id} 尚未初始化轮次状态`)

    return boundary
  }
}
