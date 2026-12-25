import type { Context } from '@deepseek-ai/cordis'
import type { SessionData, SessionEvent } from '../session-data.ts'
import type { SessionRegistration } from '../session.ts'
import { Service } from '@deepseek-ai/cordis'
import { Session } from '../session.ts'
import { frozenSnapshot } from '../snapshot.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessions: SessionStore
  }

  interface Events {
    'session/created': (session: Session) => void
    'session/event': (session: Session, event: SessionEvent) => void
    'session/disposed': (session: Session) => void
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

  async prepare(data: SessionData, mode: 'create' | 'restore') {
    const { id } = data.header

    this.assertIdAvailable(id)

    const session = new Session(data, () => this.registrationsById.get(id))
    const history = await data.readEvents()

    if (mode === 'create')
      return { session, history }

    const lastTurnEvent = history.findLast(event => event.type === 'turn/start' || event.type === 'turn/end')

    if (lastTurnEvent?.type === 'turn/start')
      throw new Error(`会话 ${id} 存在未结束的 Turn，需要先修复历史`)

    if (history.at(-1)?.type === 'session/end-seed')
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
      'session/created',
      session,
    ])

    for (const notify of listeners) {
      // 同步错误直接向上冒泡
      const result: unknown = notify(session)

      // 尝试处理可能存在的异步错误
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
      this.ctx.emit('session/disposed', session)
    }
    catch (error) {
      this.ctx.logger.warn(`会话 ${session.id} 的 session/disposed 监听失败`, error)
    }
  }
}
