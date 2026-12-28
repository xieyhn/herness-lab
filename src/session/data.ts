import type { SessionEvent } from './events.ts'
import type { SessionData, SessionDataService, SessionHeader } from './types.ts'
import { frozenSnapshot } from '../shared/snapshot.ts'
import { buildInterruptedTurnClosers } from './repair.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessionData: SessionDataService
  }
}

export interface SessionRecord {
  header: SessionHeader
  events: SessionEvent[]
}

export interface SessionStorage {
  list: SessionDataService['list']
  create: (record: SessionRecord) => void
  load: (id: string) => SessionRecord | undefined
  append: (id: string, batch: readonly SessionEvent[]) => void
}

export function createSessionDataService(storage: SessionStorage): SessionDataService {
  const writers = new Set<string>()

  function acquire(record: SessionRecord): SessionData {
    const { id } = record.header

    if (writers.has(id))
      throw new Error(`会话 ${id} 正在使用`)

    const header = frozenSnapshot(record.header)
    const history = record.events.map(event => frozenSnapshot(event))
    let closed = false

    writers.add(id)

    return {
      header,

      get seq() {
        return history.length
      },

      append(batch) {
        if (closed)
          throw new Error(`会话 ${id} 已关闭`)

        if (batch.some((event, index) => event.seq !== history.length + index))
          throw new Error(`会话 ${id} 的事件序号不连续`)

        const events = frozenSnapshot(batch)

        storage.append(id, events)

        history.push(...events)
      },

      async readEvents() {
        return Object.freeze(history.slice())
      },

      flush: () => Promise.resolve(),

      async close() {
        if (!closed) {
          closed = true
          writers.delete(id)
        }
      },
    }
  }

  return {
    list: () => storage.list(),

    async create(id, meta, seed) {
      const header: SessionHeader = {
        ...meta,
        version: 1,
        id,
        createdAt: Date.now(),
        isSeeded: seed !== undefined,
        inheritedEventCount: seed?.inheritedEventCount ?? 0,
      }

      const record: SessionRecord = {
        header,
        events: seed?.events ?? [],
      }

      storage.create(record)

      return acquire(record)
    },

    async open(id) {
      const record = storage.load(id)

      if (!record)
        throw new Error(`会话 ${id} 不存在`)

      const data = acquire(record)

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
}
