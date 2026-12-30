import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import z from 'zod'
import { modelRefSchema } from '../agent/model-catalog.ts'
import { historyTurnSchema, IncompleteTurnError, profileIdSchema, savedTurnSchema, TurnConflictError } from '../agent/store.ts'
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

function stepDetails(step: Row, calls: Row[]) {
  return {
    stepNo: step.step_no,
    inputCount: step.input_count,
    localCalls: calls.map(call => ({
      toolCallId: call.call_id,
      toolName: call.tool_name,
      outcome: call.status,
    })),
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
    SELECT c.step_id, c.call_id, c.tool_name, c.output_json${detailed ? ', c.status' : ''}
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
    steps: (steps.get(turn.id) ?? []).map((step) => {
      const stepCalls = calls.get(step.id) ?? []
      return {
        step,
        calls: stepCalls,
        messages: restoreMessages(messages.get(step.id) ?? [], stepCalls),
      }
    }),
  }))
}

function modelFields(row: Row) {
  return { provider: row.model_provider, modelId: row.model_id }
}

export function readReadySession(db: DatabaseSync, sessionId: string) {
  const row = db.prepare(`
    SELECT s.profile_id, s.model_provider, s.model_id, t.turn_no, EXISTS (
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

  return {
    profileId: profileIdSchema.parse(row.profile_id),
    model: modelRefSchema.parse(modelFields(row)),
  }
}

export async function loadTurnContext(db: DatabaseSync, id: string, profileId: string) {
  const { model, rows } = readTransaction(db, () => {
    const session = readReadySession(db, id)
    if (session.profileId !== profileId)
      throw new TurnConflictError('会话的 Profile 已变化，请重新打开会话后再试')

    return {
      model: session.model,
      rows: readRows(db, id, 'context'),
    }
  })

  const history = groupHistory(rows).map(({ turn, userMessage, steps }) =>
    historyTurnSchema.parse({
      id: turn.id,
      userMessage,
      steps: steps.map(item => item.messages),
    }))

  return { model, history, lastTurnId: history.at(-1)?.id ?? null }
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
    model: modelFields(turn),
    instructions: turn.instructions,
    toolNames: decode(turn.tool_names_json),
    reason: turn.reason,
    text: turn.final_text,
    unusedSupplementCount: turn.unused_supplement_count,
    steps: steps.map(({ step, messages, calls }) => ({
      ...stepDetails(step, calls),
      messages,
    })),
  }))
}
