import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type { SessionListItem, SessionState, SessionStateSummary } from '../agent/store.ts'
import z from 'zod'
import { automaticTitle, profileIdSchema } from '../agent/store.ts'
import { requireActivePause } from './sqlite-pauses.ts'
import { readTransaction } from './sqlite-transaction.ts'

export interface ActiveRuntime {
  runningTurn: (sessionId: string) => number | undefined
  repairFailures: Map<string, number>
}

const stateFields = `
  s.id, t.id AS turn_id, t.cancel_requested,
  p.id AS pause_id, p.reason, p.status AS pause_status
`

const stateTables = `
  FROM sessions s
  LEFT JOIN turns t ON t.session_id = s.id AND t.reason IS NULL
  LEFT JOIN turn_pauses p ON p.turn_id = t.id AND p.closed_at IS NULL
`

const timestamp = z.iso.datetime({ precision: 3 })
const pauseReason = z.enum(['tool-approval', 'tool-interruption', 'model-interruption'])
const pauseStatus = z.enum(['waiting', 'ready'])

function summarize(
  row: Record<string, SQLOutputValue>,
  runtime: ActiveRuntime | undefined,
): SessionStateSummary {
  if (row.turn_id === null)
    return { status: 'idle' }

  const id = z.string().parse(row.id)
  const turnId = z.int().positive().parse(row.turn_id)
  if (runtime?.repairFailures.get(id) === turnId)
    return { status: 'blocked', turnId, reason: 'repair-failed' }

  const cancelRequested = row.cancel_requested === 1
  if (row.pause_id === null) {
    if (runtime?.runningTurn(id) === turnId)
      return { status: 'running', turnId, cancelRequested }

    return { status: 'blocked', turnId, reason: 'execution-unknown' }
  }

  return {
    status: 'paused',
    turnId,
    pauseId: z.uuid().parse(row.pause_id),
    pauseStatus: pauseStatus.parse(row.pause_status),
    reason: pauseReason.parse(row.reason),
    cancelRequested,
  }
}

export function listSqliteSessions(db: DatabaseSync, runtime?: ActiveRuntime): SessionListItem[] {
  const rows = db.prepare(`
    SELECT
      ${stateFields},
      s.profile_id,
      s.manual_title,
      s.created_at,
      s.updated_at,
      s.last_activity_at,
      (
        SELECT
          CASE
            WHEN json_type(first_turn.user_message_json, '$.content') = 'text'
            THEN json_extract(first_turn.user_message_json, '$.content')
          END
        FROM session_turns first_turn
        WHERE first_turn.visible_session_id = s.id
          AND s.manual_title IS NULL
        ORDER BY first_turn.turn_no
        LIMIT 1
      ) AS first_prompt
    ${stateTables}
    ORDER BY s.last_activity_at DESC
  `).all()

  return rows.map(row => ({
    id: z.string().parse(row.id),
    profileId: profileIdSchema.parse(row.profile_id),
    title: typeof row.manual_title === 'string'
      ? row.manual_title
      : automaticTitle(row.first_prompt),
    createdAt: timestamp.parse(row.created_at),
    updatedAt: timestamp.parse(row.updated_at),
    lastActivityAt: timestamp.parse(row.last_activity_at),
    state: summarize(row, runtime),
  }))
}

export function getSqliteSessionState(
  db: DatabaseSync,
  sessionId: string,
  runtime?: ActiveRuntime,
): SessionState {
  return readTransaction(db, () => {
    const row = db.prepare(`
      SELECT ${stateFields}
      ${stateTables}
      WHERE s.id = ?
    `).get(sessionId)
    if (!row)
      throw new Error('会话不存在')

    const state = summarize(row, runtime)
    if (state.status !== 'paused')
      return state

    const { pause } = requireActivePause(db, { sessionId, pauseId: state.pauseId })
    return { status: 'paused', pause, cancelRequested: state.cancelRequested }
  })
}
