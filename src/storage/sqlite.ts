import type { UserModelMessage } from 'ai'
import type { DatabaseSync } from 'node:sqlite'
import type {
  Progress,
  SessionCatalog,
  SessionSelection,
  SessionStore,
  TurnRecorder,
} from '../agent/store.ts'
import { randomUUID } from 'node:crypto'
import z from 'zod'
import {
  automaticTitle,
  IncompleteTurnError,
  savedTurnSchema,
  selectionSchema,
} from '../agent/store.ts'

function createSqliteSessionStore(
  db: DatabaseSync,
  sessionId: string,
): SessionStore {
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

  async function checkReady() {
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

  async function getTurns() {
    return list.all(sessionId).map((row) => {
      const data = z.string().parse(row.data)

      return savedTurnSchema.parse(JSON.parse(data))
    })
  }

  function prepareTurn(userMessage: UserModelMessage): TurnRecorder {
    let id: number | bigint | undefined

    const events: Progress[] = []

    function write(phase: Progress['type'] | 'closed', value: unknown) {
      const data = JSON.stringify(value)

      if (id === undefined)
        id = insert.run(sessionId, phase, data).lastInsertRowid
      else if (update.run(phase, data, id).changes !== 1)
        throw new Error(`无法更新当前轮次`)
    }

    async function record(event: Progress) {
      events.push(event)

      write(event.type, { userMessage, events })
    }

    const finish: TurnRecorder['finish'] = async (turn) => {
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

export function createSqliteSessionCatalog(
  db: DatabaseSync,
  defaultSelection: SessionSelection,
): SessionCatalog {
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
      manual_title TEXT,
      selection TEXT NOT NULL CHECK (json_valid(selection))
    ) STRICT;
  `)

  const defaults = selectionSchema.parse(defaultSelection)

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

  async function create(selection: SessionSelection) {
    const id = randomUUID()

    insert.run(id, JSON.stringify(selectionSchema.parse(selection)))

    return id
  }

  function readSelection(id: string) {
    const row = find.get(id)

    if (!row)
      throw new Error('会话不存在')

    const data = z.string().parse(row.selection)

    return selectionSchema.parse(JSON.parse(data))
  }

  async function setSelection(id: string, selection: SessionSelection) {
    const current = readSelection(id)

    if (current.presetKey !== selection.presetKey && started.get(id))
      throw new Error(`会话已开始，不能更换预设`)

    updateSelection.run(JSON.stringify(selectionSchema.parse(selection)), id)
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

  async function open(id: string) {
    if (!find.get(id))
      throw new Error('会话不存在')

    const store = createSqliteSessionStore(db, id)

    await store.checkReady()

    return store
  }

  return {
    defaults,
    create,
    list,
    rename,
    open,
    getSelection: async id => readSelection(id),
    setSelection,
  }
}
