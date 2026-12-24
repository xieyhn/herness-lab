import type { Context } from '@deepseek-ai/cordis'
import type { SessionData, SessionDataService, SessionEvent, SessionHeader } from '../session-data.ts'
import { frozenSnapshot } from '../snapshot.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessionData: SessionDataService
  }
}

class MemorySessionData implements SessionData {
  private readonly events: SessionEvent[] = []

  constructor(readonly header: SessionHeader) {}

  get seq() {
    return this.events.length
  }

  append(events: readonly SessionEvent[]) {
    this.events.push(...frozenSnapshot(events))
  }

  async readEvents() {
    return Object.freeze([...this.events])
  }

  flush() {
    return Promise.resolve()
  }

  close() {
    return Promise.resolve()
  }
}

export function apply(ctx: Context) {
  const service: SessionDataService = {
    async create(id, meta) {
      const header: SessionHeader = Object.freeze({
        ...meta,
        version: 1,
        id,
        createdAt: Date.now(),
        isSeeded: false,
      })
      return new MemorySessionData(header)
    },
  }

  ctx.provide('sessionData', service)
}
