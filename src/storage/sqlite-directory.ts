import type { DatabaseSync } from 'node:sqlite'
import type { SessionCatalog, SessionSelection } from '../agent/store.ts'
import { randomUUID } from 'node:crypto'
import z from 'zod'
import { automaticTitle, IncompleteTurnError, selectionSchema, TurnConflictError } from '../agent/store.ts'
import { initializeSqliteSchema } from './sqlite-schema.ts'

export function readReadySelection(db: DatabaseSync, sessionId: string) {
  const row = db.prepare(`
    SELECT s.model_key AS modelKey, s.preset_key AS presetKey, t.id, EXISTS (
      SELECT 1
      FROM steps p
      JOIN tool_calls c ON c.step_id = p.id
      WHERE p.turn_id = t.id AND c.status = 'started'
    ) AS has_unconfirmed_tool
    FROM sessions s
    LEFT JOIN turns t ON t.session_id = s.id AND t.reason IS NULL
    WHERE s.id = ?
  `).get(sessionId)

  if (!row)
    throw new Error('会话不存在')

  if (row.id !== null) {
    const issue = row.has_unconfirmed_tool ? '工具结果未知' : '轮次尚未结束'
    throw new IncompleteTurnError(
      `第 ${row.id} 条记录需要核对，${issue}，已暂停该会话`,
    )
  }

  return selectionSchema.parse(row)
}

export function createSqliteSessionDirectory(
  db: DatabaseSync,
  defaultSelection: SessionSelection,
): Omit<SessionCatalog, 'open'> {
  const defaults = selectionSchema.parse(defaultSelection)

  initializeSqliteSchema(db)

  const insert = db.prepare(`
    INSERT INTO sessions(id, model_key, preset_key)
    VALUES (?, ?, ?)
  `)

  const findState = db.prepare(`
    SELECT EXISTS (
      SELECT 1 FROM turns WHERE session_id = sessions.id AND reason IS NULL
    ) AS busy
    FROM sessions WHERE id = ?
  `)

  const updateTitle = db.prepare(`
    UPDATE sessions
    SET manual_title = ?
    WHERE id = ?
  `)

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

  const updateSelection = db.prepare(`
    UPDATE sessions
    SET
      model_key = :modelKey,
      preset_key = :presetKey
    WHERE id = :id
      AND NOT EXISTS (
        SELECT 1 FROM turns WHERE session_id = :id AND reason IS NULL
      )
      AND (
        preset_key = :presetKey
        OR NOT EXISTS (
          SELECT 1
          FROM turns
          WHERE session_id = :id
        )
      )
  `)

  async function create(selection: SessionSelection) {
    const { modelKey, presetKey } = selectionSchema.parse(selection)

    const id = randomUUID()

    insert.run(id, modelKey, presetKey)

    return id
  }

  async function setSelection(
    id: string,
    selection: SessionSelection,
  ) {
    const next = selectionSchema.parse(selection)

    if (updateSelection.run({ id, ...next }).changes === 1)
      return

    const state = findState.get(id)

    if (!state)
      throw new Error('会话不存在')

    if (state.busy)
      throw new TurnConflictError('会话有未结束轮次，暂时不能切换配置')

    throw new Error('会话已开始，不能更换预设')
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
    const name = title.trim()

    if (!name)
      throw new Error('会话标题不能为空')

    if (updateTitle.run(name, id).changes !== 1)
      throw new Error('会话不存在')
  }

  return {
    defaults,
    create,
    list,
    rename,
    setSelection,
  }
}
