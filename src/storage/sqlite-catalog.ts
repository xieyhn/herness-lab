import type { DatabaseSync } from 'node:sqlite'
import type { SessionCatalog, StoredSessionConfig } from '../agent/store.ts'
import { randomUUID } from 'node:crypto'
import z from 'zod'
import { automaticTitle, storedSessionConfigSchema } from '../agent/store.ts'
import { readSqliteTurns } from './sqlite-history.ts'
import { initializeSqliteSchema } from './sqlite-schema.ts'
import { openSqliteSession } from './sqlite-session.ts'

export function createSqliteSessionCatalog(db: DatabaseSync): SessionCatalog {
  initializeSqliteSchema(db)

  const insert = db.prepare(`
    INSERT INTO sessions(id, model_provider, model_id, instructions, tool_names_json)
    VALUES (?, ?, ?, ?, ?)
  `)

  const updateTitle = db.prepare('UPDATE sessions SET manual_title = ? WHERE id = ?')

  const summaries = db.prepare(`
    SELECT
      s.id,
      s.manual_title,
      (
        SELECT
          CASE
            WHEN json_type(t.user_message_json, '$.content') = 'text'
            THEN json_extract(t.user_message_json, '$.content')
          END
        FROM turns t
        WHERE t.session_id = s.id
          AND s.manual_title IS NULL
        ORDER BY t.id
        LIMIT 1
      ) AS first_prompt
    FROM sessions s
    ORDER BY s.rowid DESC
  `)

  async function create(config: StoredSessionConfig) {
    const { model, instructions, toolNames } = storedSessionConfigSchema.parse(config)
    const id = randomUUID()

    insert.run(id, model.provider, model.modelId, instructions, JSON.stringify(toolNames))

    return id
  }

  async function list() {
    return summaries.all().map(row => ({
      id: z.string().parse(row.id),
      title: typeof row.manual_title === 'string'
        ? row.manual_title
        : automaticTitle(row.first_prompt),
    }))
  }

  async function rename(id: string, title: string) {
    if (updateTitle.run(title, id).changes !== 1)
      throw new Error('会话不存在')
  }

  return {
    create,
    list,
    rename,
    getTurns: id => readSqliteTurns(db, id),
    open: async id => openSqliteSession(db, id),
  }
}
