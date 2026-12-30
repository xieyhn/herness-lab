import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import z from 'zod'
import { historyTurnSchema, IncompleteTurnError, savedTurnSchema, storedSessionConfigSchema } from '../agent/store.ts'
import { readTransaction } from './sqlite-transaction.ts'

type Row = Record<string, SQLOutputValue>

function decode(value: unknown): unknown {
  return JSON.parse(z.string().parse(value))
}

function restoreMessages(messages: Row[], calls: Row[]) {
  const supplements: unknown[] = []
  const modelMessages: unknown[] = []

  for (const row of messages) {
    const message = decode(row.message_json)

    if (row.source === 'inbox')
      supplements.push(message)
    else
      modelMessages.push(message)
  }

  const localResults = calls.map(call => ({
    type: 'tool-result',
    toolCallId: call.call_id,
    toolName: call.tool_name,
    output: decode(call.output_json),
  }))

  return { supplements, modelMessages, localResults }
}

function stepDetails(step: Row) {
  return {
    stepNo: step.step_no,
    inputCount: step.input_count,
    finishReason: step.finish_reason,
    interruption: step.interruption,
    httpStatus: step.http_status,

    usage: step.usage_details_json === null
      ? null
      : {
          inputTokens: step.input_tokens,
          outputTokens: step.output_tokens,
          totalTokens: step.total_tokens,
          details: decode(step.usage_details_json),
        },
  }
}

function readRows(db: DatabaseSync, id: string, mode: 'context' | 'details') {
  const detailed = mode === 'details'
  const turns = db.prepare(`
    SELECT ${detailed ? '*' : 'id, user_message_json'} FROM session_turns
    WHERE visible_session_id = ? AND reason IS NOT NULL
    ORDER BY turn_no
  `).all(id)

  const steps = db.prepare(`
    SELECT ${detailed ? 's.*' : 's.id, s.turn_id'} FROM steps s
    JOIN session_turns t ON t.id = s.turn_id
    WHERE t.visible_session_id = ? AND t.reason IS NOT NULL
    ORDER BY t.turn_no, s.step_no
  `).all(id)

  const messages = db.prepare(`
    SELECT m.step_id, m.source, m.message_json FROM messages m
    JOIN steps s ON s.id = m.step_id
    JOIN session_turns t ON t.id = s.turn_id
    WHERE t.visible_session_id = ? AND t.reason IS NOT NULL
    ORDER BY t.turn_no, s.step_no, m.position
  `).all(id)

  const calls = db.prepare(`
    SELECT c.step_id, c.call_id, c.tool_name, c.output_json
    FROM tool_calls c
    JOIN steps s ON s.id = c.step_id
    JOIN session_turns t ON t.id = s.turn_id
    WHERE t.visible_session_id = ? AND t.reason IS NOT NULL
    ORDER BY t.turn_no, s.step_no, c.position
  `).all(id)

  return { turns, steps, messages, calls }
}

function groupHistory(rows: ReturnType<typeof readRows>) {
  const steps = Map.groupBy(rows.steps, row => row.turn_id)
  const messages = Map.groupBy(rows.messages, row => row.step_id)
  const calls = Map.groupBy(rows.calls, row => row.step_id)

  return rows.turns.map(turn => ({
    turn,
    userMessage: decode(turn.user_message_json),
    steps: (steps.get(turn.id) ?? []).map(step => ({
      step,
      messages: restoreMessages(messages.get(step.id) ?? [], calls.get(step.id) ?? []),
    })),
  }))
}

function configFields(row: Row) {
  return {
    model: { provider: row.model_provider, modelId: row.model_id },
    instructions: row.instructions,
    toolNames: decode(row.tool_names_json),
  }
}

export function readReadySessionConfig(db: DatabaseSync, sessionId: string) {
  const row = db.prepare(`
    SELECT s.model_provider, s.model_id, s.instructions, s.tool_names_json, t.turn_no, EXISTS (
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

  if (row.turn_no !== null) {
    const issue = row.has_unconfirmed_tool
      ? '工具结果未知'
      : '轮次尚未结束'

    throw new IncompleteTurnError(
      `第 ${row.turn_no} 条记录需要核对，${issue}，已暂停该会话`,
    )
  }

  return storedSessionConfigSchema.parse(configFields(row))
}

export async function loadTurnContext(db: DatabaseSync, id: string) {
  const { config, rows } = readTransaction(db, () => ({
    config: readReadySessionConfig(db, id),
    rows: readRows(db, id, 'context'),
  }))

  const history = groupHistory(rows).map(({ turn, userMessage, steps }) =>
    historyTurnSchema.parse({
      id: turn.id,
      userMessage,
      steps: steps.map(item => item.messages),
    }))

  return { config, history, lastTurnId: history.at(-1)?.id ?? null }
}

export async function readSqliteTurns(db: DatabaseSync, id: string) {
  const rows = readTransaction(db, () => {
    if (!db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(id))
      throw new Error('会话不存在')

    return readRows(db, id, 'details')
  })

  return groupHistory(rows).map(({ turn, userMessage, steps }) => savedTurnSchema.parse({
    id: turn.id,
    userMessage,
    ownerSessionId: turn.session_id,
    turnNo: turn.turn_no,
    ...configFields(turn),
    reason: turn.reason,
    text: turn.final_text,
    unusedSupplementCount: turn.unused_supplement_count,
    steps: steps.map(({ step, messages }) => ({
      ...stepDetails(step),
      messages,
    })),
  }))
}
