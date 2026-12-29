import type { ToolResultPart, UserModelMessage } from 'ai'
import type { DatabaseSync } from 'node:sqlite'
import type { RunResult } from './run.ts'
import type { Turn } from './session.ts'
import type { StepRecord } from './step.ts'
import { randomUUID } from 'node:crypto'
import { assistantModelMessageSchema, toolModelMessageSchema, userModelMessageSchema } from 'ai'
import z from 'zod'

type Progress
  = | { type: 'step-start', supplements: UserModelMessage[] }
    | { type: 'tool-start', toolCallId: string, toolName: string, input: unknown }
    | { type: 'tool-end', toolCallId: string, output: ToolResultPart['output'] }
    | { type: 'step-end', step: StepRecord }

export type RecordProgress = (event: Progress) => void

const selectionSchema = z.object({
  modelKey: z.string().min(1),
  presetKey: z.string().min(1),
})

export type SessionSelection = z.infer<typeof selectionSchema>

const savedTurn = z.looseObject({
  userMessage: userModelMessageSchema,
  unusedSupplementCount: z.int().nonnegative(),
  reason: z.string(),
  text: z.string(),
  steps: z.array(z.looseObject({
    inputCount: z.int().nonnegative(),
    supplements: z.array(userModelMessageSchema),
    outputMessages: z.array(z.union([
      assistantModelMessageSchema,
      toolModelMessageSchema,
    ])),
    finishReason: z.string().nullable(),
    text: z.string(),
  })),
})

export class IncompleteTurnError extends Error {}

function createSessionStore(db: DatabaseSync, sessionId: string) {
  const pending = db.prepare(`
    SELECT id, phase
    FROM turns
    WHERE session_id = ? AND phase <> 'closed'
  `)

  const list = db.prepare(`
    SELECT data
    FROM turns
    WHERE session_id = ? AND phase = 'closed'
    ORDER BY id
  `)

  const insert = db.prepare(`
    INSERT INTO turns(session_id, phase, data)
    VALUES (?, ?, ?)
  `)

  const update = db.prepare(`
    UPDATE turns
    SET phase = ?, data = ?
    WHERE id = ? AND phase <> 'closed'
  `)

  function checkReady() {
    const row = pending.get(sessionId)

    if (!row)
      return

    const issue = row.phase === 'tool-start'
      ? '工具结果未知'
      : '轮次尚未结束'

    throw new IncompleteTurnError(
      `第 ${row.id} 条记录需要核对，${issue}，已暂停该会话`,
    )
  }

  function getTurns() {
    return list.all(sessionId).map((row) => {
      const data = z.string().parse(row.data)

      return savedTurn.parse(JSON.parse(data))
    })
  }

  function prepareTurn(userMessage: UserModelMessage) {
    let id: number | bigint | undefined

    const events: Progress[] = []

    function write(phase: Progress['type'] | 'closed', value: unknown) {
      const data = JSON.stringify(value)

      if (id === undefined)
        id = insert.run(sessionId, phase, data).lastInsertRowid
      else if (update.run(phase, data, id).changes !== 1)
        throw new Error(`无法更新当前轮次`)
    }

    function record(event: Progress) {
      events.push(event)

      write(event.type, { userMessage, events })
    }

    function finish(turn: Turn<RunResult>) {
      if (id !== undefined)
        write('closed', turn)
    }

    return { record, finish }
  }

  return {
    id: sessionId,
    checkReady,
    getTurns,
    prepareTurn,
  }
}

export type SessionStore = ReturnType<typeof createSessionStore>

function automaticTitle(prompt: unknown) {
  const text = typeof prompt === 'string'
    ? prompt.trim().replace(/\s+/gu, ' ')
    : ''

  return Array.from(text)
    .slice(0, 32)
    .join('')
    .trimEnd() || '新会话'
}

export function createSessionCatalog(
  db: DatabaseSync,
  defaultSelection: SessionSelection,
) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS turns (
      id INTEGER PRIMARY KEY,
      session_id TEXT NOT NULL,
      phase TEXT NOT NULL,
      data TEXT NOT NULL CHECK (json_valid(data))
    ) STRICT;

    CREATE INDEX IF NOT EXISTS turn_order
      ON turns(session_id, id);

    CREATE UNIQUE INDEX IF NOT EXISTS active_turn
      ON turns(session_id)
      WHERE phase <> 'closed';

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      manual_title TEXT
    ) STRICT;

    INSERT OR IGNORE INTO sessions(id)
      SELECT DISTINCT session_id FROM turns;
  `)

  const columns = db.prepare(`PRAGMA table_info(sessions)`).all()

  if (!columns.some(column => column.name === 'selection'))
    db.exec('ALTER TABLE sessions ADD COLUMN selection TEXT')

  const defaults = selectionSchema.parse(defaultSelection)

  db.prepare('UPDATE sessions SET selection = ? WHERE selection IS NULL')
    .run(JSON.stringify(defaults))

  const insert = db.prepare(`
    INSERT INTO sessions(id, selection)
    VALUES (?, ?)
  `)

  const find = db.prepare(`
    SELECT selection
    FROM sessions
    WHERE id = ?
  `)

  const updateTitle = db.prepare(`
    UPDATE sessions
    SET manual_title = ?
    WHERE id = ?
  `)

  const summaries = db.prepare(`
    SELECT s.id, s.manual_title, (
      SELECT json_extract(t.data, '$.userMessage.content')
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
    SET selection = ?
    WHERE id = ?
  `)

  const started = db.prepare(`
    SELECT 1
    FROM turns
    WHERE session_id = ?
    LIMIT 1
  `)

  function create(selection: SessionSelection) {
    const id = randomUUID()

    insert.run(id, JSON.stringify(selectionSchema.parse(selection)))

    return id
  }

  function getSelection(id: string) {
    const row = find.get(id)

    if (!row)
      throw new Error('会话不存在')

    const data = z.string().parse(row.selection)

    return selectionSchema.parse(JSON.parse(data))
  }

  function setSelection(id: string, selection: SessionSelection) {
    const current = getSelection(id)

    if (current.presetKey !== selection.presetKey && started.get(id))
      throw new Error(`会话已开始，不能更换预设`)

    updateSelection.run(JSON.stringify(selectionSchema.parse(selection)), id)
  }

  function list() {
    return summaries.all().map(row => ({
      id: z.string().parse(row.id),
      title: typeof row.manual_title === 'string'
        ? row.manual_title
        : automaticTitle(row.first_prompt),
    }))
  }

  function rename(id: string, title: string) {
    const name = title.trim()

    if (!name)
      throw new Error('会话标题不能为空')

    if (updateTitle.run(name, id).changes !== 1)
      throw new Error('会话不存在')
  }

  function open(id: string) {
    if (!find.get(id))
      throw new Error('会话不存在')

    const store = createSessionStore(db, id)

    store.checkReady()

    return store
  }

  return {
    defaults,
    create,
    list,
    rename,
    open,
    getSelection,
    setSelection,
  }
}

export type SessionCatalog = ReturnType<typeof createSessionCatalog>
