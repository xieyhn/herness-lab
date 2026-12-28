import type { Context } from '@deepseek-ai/cordis'
import type { ContextLimits } from '../llm/context-budget.ts'
import type { ForkSeed } from '../session/fork.ts'
import type { Session } from '../session/session.ts'
import type { InboxTarget, ModelSelection, SessionHeaderMeta } from '../session/types.ts'
import type { ToolFilter } from '../tools/types.ts'
import type { AgentEvents } from './events.ts'
import type { AgentInbox } from './inbox.ts'
import type { AgentModel } from './model.ts'

export type AgentStartSource = 'startup' | 'resume'
export type Awaitable<T> = T | Promise<T>

export interface AgentOptions extends ContextLimits, Partial<Pick<ModelSelection, 'provider' | 'model'>> {
  // 返回允许发给模型的项目相对路径
  getActiveFile?: () => string | undefined
  isToolVisible?: ToolFilter
  maxTokens?: number
  maxStepsPerTurn: number
  maxParallelToolCalls: number
  reasoningEffort?: ModelSelection['reasoningEffort']
  autoCompaction?: {
    // 触发自动压缩占用的窗口大小比例
    thresholdRatio: number
    // 至少保留近期原始记录 token 数，按 turn 为单位
    retainTokens: number
    // 裁剪时首尾合计保留的正文字符数
    pruneKeepChars?: number
  }
  toolResultPageChars?: number
}

export type MaintenanceTask<T> = (signal: AbortSignal) => Promise<T>

export interface SendOptions {
  target?: InboxTarget
  wakeup?: boolean
}

export interface Agent {
  readonly sessionId: string
  readonly session: Session
  readonly ctx: Context
  readonly options: Readonly<AgentOptions>
  readonly model: AgentModel
  readonly inbox: AgentInbox
  readonly status: 'idle' | 'running'

  send: (text: string, options?: SendOptions) => void
  stopGeneration: () => void
  runMaintenance: <T>(task: MaintenanceTask<T>) => Promise<T>
  whenIdle: () => Promise<void>
}

export interface TurnContext {
  agent: Agent
  signal: AbortSignal
  events: Pick<AgentEvents, 'assistantDelta'>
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
  agentOptions?: Partial<AgentOptions>
  setup?: AgentSetup
  /** 只在启动期间生效，返回句柄后通过 dispose 关闭。 */
  signal?: AbortSignal
}

export interface CreateAgentOptions extends AgentStartOptions {
  sessionId: string
  meta?: SessionHeaderMeta
  seed?: ForkSeed
}

export interface ResumeAgentOptions extends AgentStartOptions {
  resumeSessionId: string
}

export interface AgentFactory {
  createAgent: (ownerCtx: Context, options: CreateAgentOptions) => Promise<AgentHandle>
  resume: (ownerCtx: Context, options: ResumeAgentOptions) => Promise<AgentHandle>
}
