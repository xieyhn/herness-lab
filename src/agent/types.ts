import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '../session/session.ts'
import type { InboxTarget, ModelSelection, SessionHeaderMeta } from '../session/types.ts'
import type { AgentInbox } from './inbox.ts'
import type { AgentModel } from './model.ts'

export type AgentStartSource = 'startup' | 'resume'
export type Awaitable<T> = T | Promise<T>

export interface AgentOptions extends Partial<Pick<ModelSelection, 'provider' | 'model'>> {
  readonly maxTokens?: number
  readonly reasoningEffort?: ModelSelection['reasoningEffort']
}

export type MaintenanceTask<T> = (signal: AbortSignal) => Promise<T>

export interface SendOptions {
  readonly target?: InboxTarget
  readonly wakeup?: boolean
}

export interface Agent {
  readonly sessionId: string
  readonly session: Session
  readonly ctx: Context
  readonly options: AgentOptions
  readonly model: AgentModel
  readonly inbox: AgentInbox
  readonly status: 'idle' | 'running'

  send: (text: string, options?: SendOptions) => void
  getPersonaPrefix: () => string
  runMaintenance: <T>(task: MaintenanceTask<T>) => Promise<T>
  whenIdle: () => Promise<void>
}

export interface AgentHandle {
  readonly agent: Agent
  dispose: () => Promise<void>
}

// 在登记 Agent 前同步完成最后一次校验，禁止传入 async 函数。
export interface AgentSetupCommit {
  commit: () => undefined
}

export type AgentSetup = (
  agentCtx: Context,
  agent: Agent,
) => Awaitable<void | AgentSetupCommit>

export interface AgentStartOptions {
  readonly agentOptions?: AgentOptions
  readonly setup?: AgentSetup
  /** 只在启动期间生效，返回句柄后通过 dispose 关闭。 */
  readonly signal?: AbortSignal
}

export interface CreateAgentOptions extends AgentStartOptions {
  readonly sessionId: string
  readonly meta?: SessionHeaderMeta
}

export interface ResumeAgentOptions extends AgentStartOptions {
  readonly resumeSessionId: string
}

export interface AgentFactory {
  createAgent: (ownerCtx: Context, options: CreateAgentOptions) => Promise<AgentHandle>
  resume: (ownerCtx: Context, options: ResumeAgentOptions) => Promise<AgentHandle>
}
