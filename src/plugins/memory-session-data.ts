import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '../session/events.ts'
import type { SessionData, SessionDataService, SessionHeader } from '../session/types.ts'
import { buildInterruptedTurnClosers } from '../session/repair.ts'
import { frozenSnapshot } from '../shared/snapshot.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessionData: SessionDataService
  }
}

interface StoredSession {
  readonly header: SessionHeader
  readonly events: SessionEvent[]
  writer?: MemorySessionData
}

class MemorySessionData implements SessionData {
  private closedSeq?: number

  constructor(private readonly record: StoredSession) {
    if (record.writer)
      throw new Error(`会话 ${record.header.id} 正在使用`)

    record.writer = this
  }

  get header() {
    return this.record.header
  }

  get seq() {
    return this.closedSeq ?? this.record.events.length
  }

  append(events: readonly SessionEvent[]) {
    if (this.record.writer !== this)
      throw new Error(`会话 ${this.header.id} 的写入句柄已关闭`)

    this.record.events.push(...frozenSnapshot(events))
  }

  async readEvents() {
    return Object.freeze(this.record.events.slice(0, this.seq))
  }

  flush() {
    return Promise.resolve()
  }

  close() {
    if (this.record.writer === this) {
      this.closedSeq = this.seq
      delete this.record.writer
    }

    return Promise.resolve()
  }
}

export function apply(ctx: Context) {
  const records = new Map<string, StoredSession>()

  const service: SessionDataService = {
    async create(id, meta) {
      if (records.has(id))
        throw new Error(`会话 ${id} 已存在`)

      const header: SessionHeader = Object.freeze({
        ...meta,
        version: 1,
        id,
        createdAt: Date.now(),
        isSeeded: false,
      })

      const record: StoredSession = {
        header,
        events: [],
      }

      records.set(id, record)

      return new MemorySessionData(record)
    },

    async open(id) {
      const record = records.get(id)

      if (!record)
        throw new Error(`会话 ${id} 不存在`)

      const data = new MemorySessionData(record)

      try {
        const closers = buildInterruptedTurnClosers(record.events)

        if (closers.length)
          data.append(closers)

        return data
      }
      catch (error) {
        await data.close()
        throw error
      }
    },
  }

  ctx.provide('sessionData', service)
}
