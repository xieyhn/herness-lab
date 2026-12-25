import type { Context } from '@deepseek-ai/cordis'
import type { AgentInbox } from '../agent-inbox.ts'
import type { AgentModel, AgentOptions } from '../agent-model.ts'
import type { AgentEventTarget } from '../agent-scope.ts'
import type { SessionEvent, SessionHeaderMeta } from '../session-data.ts'
import type { Session } from '../session.ts'
import type { TurnBoundary } from '../turn-boundary.ts'
import type { UserMessage } from '../user-message.ts'
import { Service } from '@deepseek-ai/cordis'
import { createAgentEventTarget } from '../agent-scope.ts'
import { SessionProjection } from '../session-projection.ts'
import { advanceTurnBoundary, initialTurnBoundary } from '../turn-boundary.ts'

type AgentStartSource = 'startup' | 'resume'

interface AgentRegistration {
  readonly agent: Agent
  readonly eventTarget: AgentEventTarget

  announcement: 'pending' | 'dispatching' | 'settled'
  detachRequested: boolean
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    agents: AgentRegistry
  }

  interface Events {
    'agent/inbox/inserted': (
      this: AgentEventTarget,
      payload: {
        agent: Agent
        message: UserMessage
      },
    ) => void
    'agent/inbox/claimed': (
      this: AgentEventTarget,
      payload: {
        agent: Agent
        message: UserMessage
        turn: number
      },
    ) => void
    'agent/inbox/discarded': (
      this: AgentEventTarget,
      payload: {
        agent: Agent
        message: UserMessage
      },
    ) => void
    'agent/created': (
      this: AgentEventTarget,
      payload: {
        agent: Agent
        source: AgentStartSource
        signal: AbortSignal
      },
    ) => undefined | Promise<undefined>
    'agent/disposed': (
      this: AgentEventTarget,
      payload: {
        agent: Agent
      },
    ) => void
  }
}

export interface AgentSetupCommit {
  commit: () => undefined
}

export type AgentSetup = (
  agentCtx: Context,
  agent: Agent,
) => void | AgentSetupCommit | Promise<void | AgentSetupCommit>

interface AgentStartOptions {
  agentOptions?: AgentOptions
  setup?: AgentSetup
  signal?: AbortSignal
}

export interface CreateAgentOptions extends AgentStartOptions {
  sessionId: string
  meta?: SessionHeaderMeta
}

export interface ResumeAgentOptions extends AgentStartOptions {
  resumeSessionId: string
}

export interface Agent {
  readonly sessionId: string
  readonly session: Session

  readonly options: AgentOptions
  readonly model: AgentModel
  readonly inbox: AgentInbox

  readonly ctx: Context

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
    const { agent, announcement } = entry
    const { sessionId } = agent

    if (this.agentsBySessionId.get(sessionId) !== entry)
      return

    if (announcement === 'dispatching') {
      entry.detachRequested = true
      return
    }

    this.agentsBySessionId.delete(sessionId)

    if (announcement === 'pending')
      return

    try {
      this.ctx.emit(entry.eventTarget, 'agent/disposed', { agent })
    }
    catch (error) {
      this.ctx.logger.warn(`Agent ${sessionId} 的 agent/disposed 监听失败`, error)
    }
  }

  enter(agent: Agent): () => void {
    const { sessionId } = agent

    if (sessionId !== agent.session.id)
      throw new Error(`Agent ${sessionId} 与会话 ${agent.session.id} 不匹配`)

    if (this.agentsBySessionId.has(sessionId))
      throw new Error(`会话 ${sessionId} 已有活跃的 Agent`)

    const entry: AgentRegistration = {
      agent,
      eventTarget: createAgentEventTarget(agent),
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
      await this.ctx.serial(entry.eventTarget, 'agent/created', {
        agent,
        source,
        signal,
      })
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
