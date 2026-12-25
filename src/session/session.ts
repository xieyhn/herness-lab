import type { SessionEvent, SessionEventInput, SessionEventOf } from './events.ts'
import type { SessionData } from './types.ts'
import { Context } from '@deepseek-ai/cordis'
import { frozenSnapshot } from '../shared/snapshot.ts'

const sessionKey = Symbol('session')

declare module '@deepseek-ai/cordis' {
  interface Context {
    readonly [sessionKey]?: Session
  }
}

/** 通过此上下文注册的监听器只接收该 Session 实例的事件。 */
export function forSession(ctx: Context, session: Session): Context {
  return ctx.extend({ [sessionKey]: session })
}

export interface SessionRegistration {
  readonly session: Session
  readonly eventContext: Context

  announcement: 'pending' | 'dispatching' | 'complete' | 'failed'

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

  [Context.filter](listenerCtx: Context) {
    const owner = listenerCtx[sessionKey]
    return owner === undefined || owner === this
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

  append<T extends SessionEventInput>(input: T): SessionEventOf<T['type']>
  append(input: SessionEventInput): SessionEvent {
    this.requireWritableRegistration()

    const snapshot = frozenSnapshot(input)

    // 复制输入时可能触发 getter 并关闭会话，提交前需要再次确认写入权。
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
        this,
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
