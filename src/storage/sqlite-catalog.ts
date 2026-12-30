import type { DatabaseSync } from 'node:sqlite'
import type { SessionCatalog, StoredSessionConfig } from '../agent/store.ts'
import { randomUUID } from 'node:crypto'
import z from 'zod'
import { automaticTitle, storedSessionConfigSchema } from '../agent/store.ts'
import { readSqliteTurns } from './sqlite-history.ts'
import { initializeSqliteSchema } from './sqlite-schema.ts'
import { openSqliteSession } from './sqlite-session.ts'
import { writeTransaction } from './sqlite-transaction.ts'

const timestamp = z.iso.datetime({ precision: 3 })

export function createSqliteSessionCatalog(db: DatabaseSync): SessionCatalog {
  initializeSqliteSchema(db)

  const insert = db.prepare(`
    INSERT INTO sessions(id, model_provider, model_id, instructions, tool_names_json)
    VALUES (?, ?, ?, ?, ?)
  `)

  const updateTitle = db.prepare(`
    UPDATE sessions SET manual_title = ? WHERE id = ?
  `)

  const summaries = db.prepare(`
    SELECT
      s.id,
      s.manual_title,
      s.created_at,
      s.updated_at,
      s.last_activity_at,
      (
        SELECT
          CASE
            WHEN json_type(t.user_message_json, '$.content') = 'text'
            THEN json_extract(t.user_message_json, '$.content')
          END
        FROM session_turns t
        WHERE t.visible_session_id = s.id
          AND s.manual_title IS NULL
        ORDER BY t.turn_no
        LIMIT 1
      ) AS first_prompt
    FROM sessions s
    ORDER BY s.last_activity_at DESC
  `)

  const createBranch = db.prepare(`
    INSERT INTO sessions (
      id,
      model_provider,
      model_id,
      instructions,
      tool_names_json
    )
    SELECT
      ?,
      model_provider,
      model_id,
      instructions,
      tool_names_json
    FROM session_turns
    WHERE visible_session_id = ?
      AND id = ?
      AND reason IS NOT NULL
  `)

  const inheritPrefix = db.prepare(`
    INSERT INTO inherited_turns (
      session_id,
      turn_id
    )
    SELECT ?, id
    FROM session_turns
    WHERE visible_session_id = ?
      AND turn_no <= (SELECT turn_no FROM turns WHERE id = ?)
      AND reason IS NOT NULL
  `)

  async function create(config: StoredSessionConfig) {
    const { model, instructions, toolNames } = storedSessionConfigSchema.parse(config)
    const id = randomUUID()

    insert.run(id, model.provider, model.modelId, instructions, JSON.stringify(toolNames))

    return id
  }

  async function fork(sourceId: string, turnId: number) {
    const id = randomUUID()

    return writeTransaction(db, () => {
      const result = createBranch.run(id, sourceId, turnId)

      if (result.changes !== 1)
        throw new Error(`分支点必须是来源会话中已结束的轮次`)

      inheritPrefix.run(id, sourceId, turnId)

      return id
    })
  }

  async function list() {
    return summaries.all().map(row => ({
      id: z.string().parse(row.id),
      title: typeof row.manual_title === 'string'
        ? row.manual_title
        : automaticTitle(row.first_prompt),
      createdAt: timestamp.parse(row.created_at),
      updatedAt: timestamp.parse(row.updated_at),
      lastActivityAt: timestamp.parse(row.last_activity_at),
    }))
  }

  async function rename(id: string, title: string) {
    if (updateTitle.run(title, id).changes !== 1)
      throw new Error('会话不存在')
  }

  return {
    create,
    fork,
    list,
    rename,
    getTurns: id => readSqliteTurns(db, id),
    open: async id => openSqliteSession(db, id),
  }
}
