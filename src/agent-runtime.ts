import type { Context } from '@deepseek-ai/cordis'
import type { InboxState } from './agent-inbox.ts'
import type { AgentOptions } from './agent-model.ts'
import type { Agent } from './plugins/agent.ts'
import type { ModelSelection } from './session-data.ts'
import type { Session } from './session.ts'
import { AgentInbox } from './agent-inbox.ts'
import { AgentModel } from './agent-model.ts'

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

  private readonly personaPrefix: string

  private phase: AgentPhase = { kind: 'idle' }

  private activityDone = Promise.resolve()

  private closing = false

  constructor(
    ctx: Context,
    readonly session: Session,
    readonly options: AgentOptions,
    readers: RuntimeReaders,
  ) {
    this.personaPrefix = ctx.personaPrefix

    this.model = new AgentModel(options, session, readers.modelSelection)

    function notifyInbox(send: () => void) {
      try {
        send()
      }
      catch (error) {
        ctx.logger.warn(`Inbox 通知失败`, error)
      }
    }

    this.inbox = new AgentInbox(
      session,
      readers.inbox,
      {
        inserted: message => notifyInbox(() => {
          ctx.emit('agent/inbox/inserted', {
            agent: this,
            message,
          })
        }),

        claimed: (message, turn) => notifyInbox(() => {
          ctx.emit('agent/inbox/claimed', {
            agent: this,
            message,
            turn,
          })
        }),

        discarded: message => notifyInbox(() => {
          ctx.emit('agent/inbox/discarded', {
            agent: this,
            message,
          })
        }),
      },
    )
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

  shutdown() {
    this.closing = true

    if (this.phase.kind === 'maintenance') {
      this.phase.controller.abort(
        new Error(`Agent ${this.sessionId} 正在关闭`),
      )
    }

    return this.whenIdle()
  }
}
