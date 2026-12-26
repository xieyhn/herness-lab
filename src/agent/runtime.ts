import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '../session/session.ts'
import type { ModelSelection } from '../session/types.ts'
import type { InboxState } from './inbox.ts'
import type { Agent, AgentOptions, MaintenanceTask, SendOptions } from './types.ts'
import { createUserMessage } from '../message/user-message.ts'
import { AgentEvents } from './events.ts'
import { AgentInbox } from './inbox.ts'
import { AgentModel } from './model.ts'
import { createAgentScope } from './scope.ts'
import { runTurn } from './turn.ts'

interface RuntimeReaders {
  modelSelection: () => ModelSelection | null
  inbox: () => InboxState
}

type AgentPhase
  = | { kind: 'idle' }
    | {
      kind: 'maintenance' | 'running'
      controller: AbortController
      wakeRequested: boolean
    }

export class AgentRuntime implements Agent {
  readonly model: AgentModel
  readonly inbox: AgentInbox
  readonly scope: ReturnType<typeof createAgentScope>

  private readonly personaPrefix: string

  private phase: AgentPhase = { kind: 'idle' }

  private activityDone = Promise.resolve()

  private closing = false

  private readonly events: AgentEvents

  constructor(
    loopCtx: Context,
    readonly session: Session,
    readonly options: AgentOptions,
    readers: RuntimeReaders,
  ) {
    this.personaPrefix = loopCtx.personaPrefix

    this.scope = createAgentScope(loopCtx, this)

    this.model = new AgentModel(options, session, readers.modelSelection)
    this.events = new AgentEvents(loopCtx, this)
    this.inbox = new AgentInbox(session, readers.inbox, this.events)
  }

  get ctx() {
    return this.scope.ctx
  }

  get sessionId() {
    return this.session.id
  }

  get status(): Agent['status'] {
    return this.phase.kind === 'running'
      ? 'running'
      : 'idle'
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

    const maintenance = {
      kind: 'maintenance' as const,
      controller,
      wakeRequested: false,
    }

    this.phase = maintenance
    this.activityDone = done.promise

    return (async () => {
      let result: T

      try {
        result = await task(controller.signal)
      }
      finally {
        this.phase = { kind: 'idle' }
        done.resolve()
      }

      if (maintenance.wakeRequested)
        void this.driveInbox()

      return result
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

  stopGeneration() {
    if (this.phase.kind === 'running')
      this.phase.controller.abort()
  }

  async shutdown() {
    this.closing = true

    if (this.phase.kind !== 'idle') {
      this.phase.controller.abort(
        new Error(`Agent ${this.sessionId} 正在关闭`),
      )
    }

    await this.whenIdle()

    await this.scope.dispose()
  }

  private async driveInbox() {
    if (this.closing || this.phase.kind !== 'idle' || !this.inbox.hasPending)
      return

    const controller = new AbortController()
    const done = Promise.withResolvers<void>()

    const running = {
      kind: 'running' as const,
      controller,
      wakeRequested: false,
    }
    this.phase = running
    this.activityDone = done.promise

    try {
      while (this.inbox.hasPending) {
        controller.signal.throwIfAborted()

        await runTurn({ agent: this, signal: controller.signal, events: this.events })
      }
    }
    catch (error) {
      if (!controller.signal.aborted)
        this.events.failed(error)
    }
    finally {
      this.phase = { kind: 'idle' }
      done.resolve()

      if (running.wakeRequested)
        void this.driveInbox()
    }
  }

  send(text: string, { target = 'next-turn', wakeup = true }: SendOptions = {}) {
    if (this.closing)
      throw new Error(`Agent ${this.sessionId} 已关闭`)

    const phase = this.phase
    // 取消期间到达的唤醒消息留到下一轮处理。
    const wakeAfterStop = wakeup
      && phase.kind === 'running'
      && phase.controller.signal.aborted

    const resolvedTarget = wakeAfterStop ? 'next-turn' : target

    this.inbox.append(resolvedTarget, createUserMessage(text))

    if (!wakeup)
      return

    if (phase.kind === 'idle')
      void this.driveInbox()
    else if (phase.kind === 'maintenance' || wakeAfterStop)
      phase.wakeRequested = true
  }
}
