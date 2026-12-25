import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '../session/events.ts'
import type { SessionRegistration } from '../session/session.ts'
import type { SessionData, SessionMode } from '../session/types.ts'
import { Service } from '@deepseek-ai/cordis'
import { Session } from '../session/session.ts'
import { frozenSnapshot } from '../shared/snapshot.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessions: SessionStore
  }

  interface Events {
    'session/created': (this: Session, session: Session) => void
    'session/event': (this: Session, session: Session, event: SessionEvent) => void
    'session/disposed': (this: Session, session: Session) => void
  }
}

export default class SessionStore extends Service {
  private readonly registrationsById = new Map<string, SessionRegistration>()

  constructor(ctx: Context) {
    super(ctx, 'sessions')
  }

  get(id: string): Session | undefined {
    return this.registrationsById.get(id)?.session
  }

  private assertIdAvailable(id: string) {
    if (this.registrationsById.has(id))
      throw new Error(`会话 ${id} 已登记`)
  }

  async prepare(
    data: SessionData,
    mode: SessionMode,
    signal?: AbortSignal,
  ) {
    const { id } = data.header

    this.assertIdAvailable(id)

    const session = new Session(data, () => this.registrationsById.get(id))
    const history = await data.readEvents()

    signal?.throwIfAborted()

    if (mode === 'create' || history.at(-1)?.type === 'session/end-seed')
      return { session, history }

    const marker = frozenSnapshot<SessionEvent>({
      type: 'session/end-seed',
      data: {},
      seq: data.seq,
      time: Date.now(),
    })

    data.append([marker])

    return {
      session,
      history: Object.freeze([...history, marker]),
    }
  }

  enter(session: Session): () => void {
    const { id } = session

    this.assertIdAvailable(id)

    const registration: SessionRegistration = {
      session,
      eventContext: this.ctx,
      announcement: 'pending',
      publishingEvent: false,
      detachRequested: false,
      detach: () => this.detach(registration),
    }

    this.registrationsById.set(id, registration)

    return () => {
      if (registration.announcement === 'dispatching' || registration.publishingEvent) {
        registration.detachRequested = true
        return
      }
      this.detach(registration)
    }
  }

  announce(session: Session) {
    const registration = this.registrationsById.get(session.id)

    if (registration?.session !== session)
      throw new Error(`会话 ${session.id} 未登记`)

    if (registration.announcement !== 'pending')
      throw new Error(`会话 ${session.id} 已开始发布`)

    registration.announcement = 'dispatching'

    try {
      this.notifyCreated(session)
      registration.announcement = 'complete'
    }
    catch (error) {
      registration.announcement = 'failed'
      throw error
    }
    finally {
      if (registration.detachRequested)
        this.detach(registration)
    }
  }

  private notifyCreated(session: Session) {
    // 同步监听器可以否决创建，异步拒绝仅记录错误。
    const listeners = this.ctx.events.dispatch('emit', [
      session,
      'session/created',
      session,
    ])

    for (const notify of listeners) {
      const result: unknown = notify(session)

      void Promise.resolve(result).catch((error: unknown) => {
        this.ctx.logger.warn(`会话 ${session.id} 的 session/created 异步监听失败`, error)
      })
    }
  }

  private detach(registration: SessionRegistration) {
    const { session, announcement } = registration

    if (this.registrationsById.get(session.id) !== registration)
      return

    this.registrationsById.delete(session.id)

    if (announcement === 'pending')
      return

    try {
      this.ctx.emit(session, 'session/disposed', session)
    }
    catch (error) {
      this.ctx.logger.warn(`会话 ${session.id} 的 session/disposed 监听失败`, error)
    }
  }
}
