import type { Context } from '@deepseek-ai/cordis'
import type { UserMessage } from '../message/user-message.ts'
import type { StepPosition } from '../session/events.ts'
import type { InboxNotifications } from './inbox.ts'
import type { AgentEventTarget } from './scope.ts'
import type { Agent, AgentStartSource, Awaitable } from './types.ts'
import { createAgentEventTarget } from './scope.ts'

type AgentListener<Payload = object, Result = void> = (
  this: AgentEventTarget,
  payload: { agent: Agent } & Payload,
) => Result

interface InboxMessagePayload {
  message: UserMessage
}

interface CreationPayload {
  source: AgentStartSource
  signal: AbortSignal
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    'agent/created': AgentListener<CreationPayload, Awaitable<undefined>>
    'agent/disposed': AgentListener
    'agent/inbox/inserted': AgentListener<InboxMessagePayload>
    'agent/inbox/claimed': AgentListener<InboxMessagePayload & { turn: number }>
    'agent/inbox/discarded': AgentListener<InboxMessagePayload>
    'agent/error': AgentListener<{ error: unknown }>
    'agent/assistant-stream': AgentListener<StepPosition & { text: string }>
  }
}

/** 事件过滤和消息中的 agent 必须指向同一个运行时实例。 */
export class AgentEvents implements InboxNotifications {
  private readonly target: AgentEventTarget

  constructor(
    private readonly ctx: Context,
    private readonly agent: Agent,
  ) {
    this.target = createAgentEventTarget(agent)
  }

  // 创建监听器可以阻止启动。其他通知发生在状态变更后，失败只记录日志。
  created(source: AgentStartSource, signal: AbortSignal) {
    return this.ctx.serial(this.target, 'agent/created', { agent: this.agent, source, signal })
  }

  private notify(send: () => void) {
    try {
      send()
    }
    catch (error) {
      this.ctx.logger.warn(`Agent ${this.agent.sessionId} 事件通知失败`, error)
    }
  }

  disposed() {
    this.notify(() => this.ctx.emit(this.target, 'agent/disposed', { agent: this.agent }))
  }

  inserted(message: UserMessage) {
    this.notify(() => this.ctx.emit(this.target, 'agent/inbox/inserted', { agent: this.agent, message }))
  }

  claimed(message: UserMessage, turn: number) {
    this.notify(() => this.ctx.emit(this.target, 'agent/inbox/claimed', { agent: this.agent, message, turn }))
  }

  discarded(message: UserMessage) {
    this.notify(() => this.ctx.emit(this.target, 'agent/inbox/discarded', { agent: this.agent, message }))
  }

  failed(error: unknown) {
    this.notify(() => this.ctx.emit(this.target, 'agent/error', {
      agent: this.agent,
      error,
    }))
  }

  assistantDelta(position: StepPosition, text: string) {
    this.notify(() => this.ctx.emit(this.target, 'agent/assistant-stream', {
      ...position,
      agent: this.agent,
      text,
    }))
  }
}
