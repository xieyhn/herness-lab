import type { Context } from '@deepseek-ai/cordis'
import type { InboxState } from './agent-inbox.ts'
import type { AgentOptions } from './agent-model.ts'
import type { Agent } from './plugins/agent.ts'
import type { ModelSelection } from './session-data.ts'
import type { Session } from './session.ts'
import { AgentInbox } from './agent-inbox.ts'
import { AgentModel } from './agent-model.ts'
import { createAgentEventTarget, createAgentScope } from './agent-scope.ts'

interface RuntimeReaders {
  modelSelection: () => ModelSelection | null
  inbox: () => InboxState
}

type AgentPhase
  = | { kind: 'idle' }
    | { kind: 'maintenance', controller: AbortController }

export class AgentRuntime implements Agent {
  readonly model: AgentModel
  readonly inbox: AgentInbox
  readonly scope: ReturnType<typeof createAgentScope>

  private readonly personaPrefix: string

  private phase: AgentPhase = { kind: 'idle' }

  private activityDone = Promise.resolve()

  private closing = false

  constructor(
    loopCtx: Context,
    readonly session: Session,
    readonly options: AgentOptions,
    readers: RuntimeReaders,
  ) {
    this.personaPrefix = loopCtx.personaPrefix

    this.scope = createAgentScope(loopCtx, this)

    const eventTarget = createAgentEventTarget(this)

    this.model = new AgentModel(
      options,
      session,
      readers.modelSelection,
    )

    function notifyInbox(send: () => void) {
      try {
        send()
      }
      catch (error) {
        loopCtx.logger.warn(`Inbox 通知失败`, error)
      }
    }

    this.inbox = new AgentInbox(
      session,
      readers.inbox,
      {
        inserted: message => notifyInbox(() => {
          loopCtx.emit(eventTarget, 'agent/inbox/inserted', {
            agent: this,
            message,
          })
        }),

        claimed: (message, turn) => notifyInbox(() => {
          loopCtx.emit(eventTarget, 'agent/inbox/claimed', {
            agent: this,
            message,
            turn,
          })
        }),

        discarded: message => notifyInbox(() => {
          loopCtx.emit(eventTarget, 'agent/inbox/discarded', {
            agent: this,
            message,
          })
        }),
      },
    )
  }

  get ctx() {
    return this.scope.ctx
  }

  get sessionId() {
    return this.session.id
  }

  getPersonaPrefix() {
    return this.personaPrefix
  }

  runMaintenance<T>(
    task: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (this.closing)
      throw new Error(`Agent ${this.sessionId} 已停止接收任务`)

    if (this.phase.kind !== 'idle')
      throw new Error(`Agent ${this.sessionId} 已有任务正在执行`)

    const controller = new AbortController()
    const done = Promise.withResolvers<void>()

    this.phase = {
      kind: 'maintenance',
      controller,
    }

    this.activityDone = done.promise

    return (async () => {
      try {
        return await task(controller.signal)
      }
      finally {
        this.phase = { kind: 'idle' }
        done.resolve()
      }
    })()
  }

  async whenIdle() {
    while (true) {
      const current = this.activityDone

      await current

      if (current === this.activityDone)
        return
    }
  }

  async shutdown() {
    this.closing = true

    if (this.phase.kind === 'maintenance') {
      this.phase.controller.abort(
        new Error(`Agent ${this.sessionId} 正在关闭`),
      )
    }

    await this.whenIdle()

    await this.scope.dispose()
  }
}
