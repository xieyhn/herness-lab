import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from './session-data.ts'
import type { Session } from './session.ts'

export class SessionProjection<State extends object | null> {
  private readonly states = new WeakMap<Session, State>()

  constructor(
    ctx: Context,
    private readonly initial: State,
    private readonly advance: (state: State, event: SessionEvent) => State,
  ) {
    ctx.on('session/event', (session, event) => {
      const current = this.states.get(session)

      if (current === undefined)
        return

      const next = this.advance(current, event)

      if (next !== current)
        this.states.set(session, next)
    }, { prepend: true })
  }

  prepare(session: Session, history: readonly SessionEvent[]) {
    if (this.states.has(session))
      return

    this.states.set(session, history.reduce(this.advance, this.initial))
  }

  stateOf(session: Session): State {
    const state = this.states.get(session)

    if (state === undefined)
      throw new Error(`会话 ${session.id} 尚未初始化投影`)

    return state
  }
}
