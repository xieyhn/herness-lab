import type { Context } from '@deepseek-ai/cordis'
import type { SessionData, SessionEvent, SessionEventInput } from './session-data.ts'
import { frozenSnapshot } from './snapshot.ts'

export interface SessionRegistration {
  readonly session: Session
  readonly eventContext: Context

  announcement: 'pending' | 'dispatching' | 'complete' | 'failed'

  // 当前是否在提交和分发事件
  publishingEvent: boolean

  detachRequested: boolean
  detach: () => void
}

export class Session {
  constructor(
    private readonly data: SessionData,
    private readonly getRegistration: () => SessionRegistration | undefined,
  ) {}

  get header() {
    return this.data.header
  }

  get id() {
    return this.header.id
  }

  get seq() {
    return this.data.seq
  }

  private requireWritableRegistration(): SessionRegistration {
    const registration = this.getRegistration()

    if (registration?.session !== this || registration.announcement !== 'complete') {
      throw new Error(`会话 ${this.id} 当前不可写`)
    }

    if (registration.publishingEvent)
      throw new Error(`会话 ${this.id} 分发事件期间禁止重复写入`)

    return registration
  }

  append<T extends SessionEventInput>(input: T): Extract<SessionEvent, { type: T['type'] }>
  append(input: SessionEventInput): SessionEvent {
    this.requireWritableRegistration()

    const snapshot = frozenSnapshot(input)

    // 两次 requireWritableRegistration 执行可以避免 structuredClone 内部产生一些副作用 （getter）
    // 情况很少
    const registration = this.requireWritableRegistration()

    const event = Object.freeze({
      ...snapshot,
      seq: this.seq,
      time: Date.now(),
    })

    this.commit(event, registration)

    return event
  }

  private commit(
    event: SessionEvent,
    registration: SessionRegistration,
  ) {
    const ctx = registration.eventContext

    registration.publishingEvent = true

    try {
      const listeners = ctx.events.dispatch('emit', [
        'session/event',
        this,
        event,
      ])

      this.data.append([event])

      const reportError = (error: unknown) => {
        ctx.logger.warn(`会话 ${this.id} 事件 ${event.seq} 监听失败`, error)
      }

      for (const listener of listeners) {
        try {
          void Promise.resolve(listener(this, event)).catch(reportError)
        }
        catch (error) {
          reportError(error)
        }
      }
    }
    finally {
      registration.publishingEvent = false

      if (registration.detachRequested)
        registration.detach()
    }
  }

  async readEvents(): Promise<readonly SessionEvent[]> {
    return this.data.readEvents()
  }
}
