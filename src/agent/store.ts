import type { ToolResultPart, UserModelMessage } from 'ai'
import type { DatabaseSync } from 'node:sqlite'
import type { RunResult } from './run.ts'
import type { Turn } from './session.ts'
import type { StepRecord } from './step.ts'
import { assistantModelMessageSchema, toolModelMessageSchema, userModelMessageSchema } from 'ai'
import z from 'zod'

type Progress
  = | { type: 'step-start', supplements: UserModelMessage[] }
    | { type: 'tool-start', toolCallId: string, toolName: string, input: unknown }
    | { type: 'tool-end', toolCallId: string, output: ToolResultPart['output'] }
    | { type: 'step-end', step: StepRecord }

export type RecordProgress = (event: Progress) => void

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

export function createSessionStore(db: DatabaseSync, sessionId: string) {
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
  `)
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

  return { checkReady, getTurns, prepareTurn }
}

export type SessionStore = ReturnType<typeof createSessionStore>
