import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '../session/session.ts'
import type { ModelSelection } from '../session/types.ts'
import type { InboxState } from './inbox.ts'
import type { Agent, AgentOptions, MaintenanceTask } from './types.ts'
import { AgentEvents } from './events.ts'
import { AgentInbox } from './inbox.ts'
import { AgentModel } from './model.ts'
import { createAgentScope } from './scope.ts'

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

    this.model = new AgentModel(options, session, readers.modelSelection)
    this.inbox = new AgentInbox(session, readers.inbox, new AgentEvents(loopCtx, this))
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

  runMaintenance<T>(task: MaintenanceTask<T>): Promise<T> {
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
