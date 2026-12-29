import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import z from 'zod'
import { historyTurnSchema, savedTurnSchema } from '../agent/store.ts'
import { readReadySelection } from './sqlite-directory.ts'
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
    SELECT ${detailed ? '*' : 'id, user_message_json'} FROM turns
    WHERE session_id = ? AND reason IS NOT NULL
    ORDER BY id
  `).all(id)

  const steps = db.prepare(`
    SELECT ${detailed ? 's.*' : 's.id, s.turn_id'} FROM steps s
    JOIN turns t ON t.id = s.turn_id
    WHERE t.session_id = ? AND t.reason IS NOT NULL
    ORDER BY s.turn_id, s.step_no
  `).all(id)

  const messages = db.prepare(`
    SELECT m.step_id, m.source, m.message_json FROM messages m
    JOIN steps s ON s.id = m.step_id
    JOIN turns t ON t.id = s.turn_id
    WHERE t.session_id = ? AND t.reason IS NOT NULL
    ORDER BY m.step_id, m.position
  `).all(id)

  const calls = db.prepare(`
    SELECT c.step_id, c.call_id, c.tool_name, c.output_json
    FROM tool_calls c
    JOIN steps s ON s.id = c.step_id
    JOIN turns t ON t.id = s.turn_id
    WHERE t.session_id = ? AND t.reason IS NOT NULL
    ORDER BY c.step_id, c.position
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

export async function loadTurnContext(db: DatabaseSync, id: string) {
  const { selection, rows } = readTransaction(db, () => ({
    selection: readReadySelection(db, id),
    rows: readRows(db, id, 'context'),
  }))

  const history = groupHistory(rows).map(({ turn, userMessage, steps }) =>
    historyTurnSchema.parse({
      id: turn.id,
      userMessage,
      steps: steps.map(item => item.messages),
    }))

  return { selection, history, lastTurnId: history.at(-1)?.id ?? null }
}

export async function readSqliteTurns(db: DatabaseSync, id: string) {
  const rows = readTransaction(db, () => readRows(db, id, 'details'))

  return groupHistory(rows).map(({ turn, userMessage, steps }) => savedTurnSchema.parse({
    id: turn.id,
    userMessage,
    modelKey: turn.model_key,
    presetKey: turn.preset_key,
    modelId: turn.model_id,
    instructions: turn.instructions,
    toolNames: decode(turn.tool_names_json),
    reason: turn.reason,
    text: turn.final_text,
    unusedSupplementCount: turn.unused_supplement_count,
    steps: steps.map(({ step, messages }) => ({
      ...stepDetails(step),
      messages,
    })),
  }))
}
