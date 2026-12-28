import type { DatabaseSync } from 'node:sqlite'
import type { SessionStorage } from './data.ts'
import type { SessionEvent } from './events.ts'
import type { SessionHeader } from './types.ts'
import z from 'zod'

const listRow = z.object({
  id: z.string(),
  createdAt: z.int(),
  title: z.string().nullable(),
  blank: z.literal([0, 1]).transform(value => value === 1),
  lastPromptAt: z.int().nullable(),
})

export function createSqliteStorage(db: DatabaseSync): SessionStorage {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      header TEXT NOT NULL CHECK (json_valid(header))
    ) STRICT;

    CREATE TABLE IF NOT EXISTS session_events (
      session_id TEXT NOT NULL REFERENCES sessions(id),
      seq INTEGER NOT NULL,
      event TEXT NOT NULL CHECK (json_valid(event)),
      PRIMARY KEY (session_id, seq)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS session_events_by_type
      ON session_events (session_id, json_extract(event, '$.type'), seq);
  `)

  const insertHeader = db.prepare(
    'INSERT INTO sessions (id, header) VALUES (?, ?)',
  )

  const selectHeader = db.prepare(
    'SELECT header FROM sessions WHERE id = ?',
  )

  const insertEvent = db.prepare(`
    INSERT INTO session_events (session_id, seq, event)
    VALUES (?, ?, ?)
  `)

  const selectEvents = db.prepare(`
    SELECT seq, event
    FROM session_events
    WHERE session_id = ?
    ORDER BY seq
  `)

  const selectList = db.prepare(`
    SELECT
      s.id,
      json_extract(s.header, '$.createdAt') AS createdAt,
      NOT EXISTS (
        SELECT 1 FROM session_events
        WHERE session_id = s.id
          AND json_extract(event, '$.type') = 'turn/start'
      ) AS blank,
      (
        SELECT json_extract(event, '$.time') FROM session_events
        WHERE session_id = s.id
          AND json_extract(event, '$.type') = 'user/message'
          AND json_extract(event, '$.data.source.kind') = 'user'
        ORDER BY seq DESC
        LIMIT 1
      ) AS lastPromptAt,
      (
        SELECT json_extract(event, '$.data.title') FROM session_events
        WHERE session_id = s.id
          AND json_extract(event, '$.type') = 'session/title'
        ORDER BY seq DESC
        LIMIT 1
      ) AS title
    FROM sessions AS s
  `)

  function transaction(write: () => void) {
    db.exec('BEGIN IMMEDIATE')

    try {
      write()
      db.exec('COMMIT')
    }
    catch (error) {
      if (db.isTransaction)
        db.exec('ROLLBACK')

      throw error
    }
  }

  function insertEvents(
    id: string,
    events: readonly SessionEvent[],
  ) {
    for (const event of events)
      insertEvent.run(id, event.seq, JSON.stringify(event))
  }

  return {
    list() {
      return selectList.all().map(row => listRow.parse(row))
    },

    create({ header, events }) {
      transaction(() => {
        insertHeader.run(header.id, JSON.stringify(header))
        insertEvents(header.id, events)
      })
    },

    load(id) {
      const row = selectHeader.get(id)

      if (!row)
        return

      if (typeof row.header !== 'string')
        throw new TypeError(`会话 ${id} 的会话头无效`)

      const header: SessionHeader = JSON.parse(row.header)

      if (header.id !== id || header.version !== 1)
        throw new Error(`会话 ${id} 的标识或版本不匹配`)

      const events = selectEvents.all(id).map((item, index) => {
        if (item.seq !== index || typeof item.event !== 'string')
          throw new Error(`会话 ${id} 的第 ${index} 条记录无效`)

        const event: SessionEvent = JSON.parse(item.event)

        if (event.seq !== index || typeof event.type !== 'string' || !event.data)
          throw new Error(`会话 ${id} 的事件 #${index} 无效`)

        return event
      })

      return { header, events }
    },

    append(id, batch) {
      transaction(() => insertEvents(id, batch))
    },
  }
}
