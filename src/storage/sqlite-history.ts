import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type { Step } from '../agent/agent-loop.ts'
import type { PauseRef, TurnPause } from '../agent/pauses.ts'
import type {
  HistoryTurn,
  ResumeTurnContext,
  SavedTurn,
  StartTurnContext,
  StoredResumeStep,
} from '../agent/store.ts'
import { isDeepStrictEqual } from 'node:util'
import { userModelMessageSchema } from 'ai'
import z from 'zod'
import { readToolExchange } from '../agent/messages.ts'
import { modelRefSchema } from '../agent/model-catalog.ts'
import {
  historyTurnSchema,
  IncompleteTurnError,
  profileIdSchema,
  savedTurnSchema,
  storedStepSchema,
  TurnConflictError,
  turnSnapshotSchema,
} from '../agent/store.ts'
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

  const localToolResults = calls.map(call => ({
    type: 'tool-result',
    toolCallId: call.call_id,
    toolName: call.tool_name,
    output: decode(call.model_visible_output_json),
  }))

  return {
    supplements,
    model: { messages: modelMessages },
    localToolResults,
  }
}

function stepDetails(step: Row, messages: ReturnType<typeof restoreMessages>) {
  const usage = step.usage_details_json === null
    ? null
    : {
        inputTokens: step.input_tokens,
        outputTokens: step.output_tokens,
        totalTokens: step.total_tokens,
        details: decode(step.usage_details_json),
      }

  return {
    supplements: messages.supplements,
    localToolResults: messages.localToolResults,
    model: {
      messages: messages.model.messages,
      inputCount: step.input_count,
      finishReason: step.finish_reason,
      interruption: step.interruption,
      httpStatus: step.http_status,
      usage,
    },
  }
}

// 在修复事务内逐项核对原始调用。缺少调用记录不能视为该步骤没有待办。
export function hasAllToolResults(db: DatabaseSync, stepId: number): boolean {
  const step = db.prepare(`
    SELECT s.* FROM steps s
    WHERE s.id = ? AND s.finish_reason = 'tool-calls'
      AND (
        SELECT status FROM model_attempts WHERE step_id = s.id
        ORDER BY attempt_no DESC LIMIT 1
      ) = 'responded'
  `).get(stepId)
  if (!step)
    throw new Error('工具步骤缺少完整的模型响应')

  const messages = db.prepare(`
    SELECT source, message_json FROM messages
    WHERE step_id = ? ORDER BY position
  `).all(stepId)
  const rows = db.prepare(`
    SELECT c.position, c.call_id, c.tool_name, c.input_json, c.status, c.model_visible_output_json,
      (
        SELECT status FROM tool_attempts
        WHERE step_id = c.step_id AND call_id = c.call_id
        ORDER BY attempt_no DESC LIMIT 1
      ) AS attempt_status
    FROM tool_calls c WHERE c.step_id = ?
    ORDER BY c.position
  `).all(stepId)

  const finished = rows.filter(row => row.model_visible_output_json !== null)
  const restored = storedStepSchema.parse(stepDetails(step, restoreMessages(messages, finished)))
  if (restored.model.status !== 'responded')
    throw new Error('工具步骤的模型响应状态异常')
  const exchange = readToolExchange(restored.model.messages)
  if (!exchange || !exchange.calls.length)
    throw new Error('工具调用与 SDK 结果不匹配')

  const local = exchange.calls.filter(call => !exchange.answered.has(call.toolCallId))
  if (local.length !== rows.length)
    throw new Error('本地工具调用数量不匹配')

  for (const [index, row] of rows.entries()) {
    const call = local[index]
    if (!call || row.position !== index || row.call_id !== call.toolCallId
      || row.tool_name !== call.toolName || !isDeepStrictEqual(decode(row.input_json), call.input)) {
      throw new Error('本地工具调用与模型请求不匹配')
    }

    if (row.status === 'planned' && row.attempt_status !== null)
      throw new Error('未执行的工具已有尝试记录')
    if (row.status === 'returned' && row.attempt_status !== 'returned')
      throw new Error('工具返回值缺少对应的执行尝试')
    if (row.status === 'started' || row.status === 'reconciled' || row.status === 'unresolved') {
      if (row.attempt_status !== 'interrupted')
        throw new Error('工具调用缺少对应的中断尝试')
    }
  }

  return finished.length === rows.length
}

function readRows(db: DatabaseSync, id: string, mode: 'context' | 'details' | { turnId: number }) {
  const detailed = mode !== 'context'
  const filter = typeof mode === 'object'
    ? 't.visible_session_id = ? AND t.session_id = t.visible_session_id AND t.id = ? AND t.reason IS NULL'
    : 't.visible_session_id = ? AND t.reason IS NOT NULL'
  const params = typeof mode === 'object'
    ? [id, mode.turnId]
    : [id]
  const turns = db.prepare(`
    SELECT ${detailed ? '*' : 'id, user_message_json'} FROM session_turns t
    WHERE ${filter}
    ORDER BY turn_no
  `).all(...params)

  const steps = db.prepare(`
    SELECT ${detailed ? 's.*' : 's.id, s.turn_id'} FROM steps s
    JOIN session_turns t ON t.id = s.turn_id
    WHERE ${filter}
    ORDER BY t.turn_no, s.step_no
  `).all(...params)

  const messages = db.prepare(`
    SELECT m.step_id, m.source, m.message_json FROM messages m
    JOIN steps s ON s.id = m.step_id
    JOIN session_turns t ON t.id = s.turn_id
    WHERE ${filter}
    ORDER BY t.turn_no, s.step_no, m.position
  `).all(...params)

  const calls = db.prepare(`
    SELECT c.step_id, c.call_id, c.tool_name, c.model_visible_output_json${detailed ? ', c.status' : ''}
    FROM tool_calls c
    JOIN steps s ON s.id = c.step_id
    JOIN session_turns t ON t.id = s.turn_id
    WHERE ${filter}
      AND NOT EXISTS (SELECT 1 FROM turn_pauses p WHERE p.step_id = s.id AND p.closed_at IS NULL)
    ORDER BY t.turn_no, s.step_no, c.position
  `).all(...params)

  // 仅历史详情读取尝试记录。模型上下文只使用每次调用选定的一份结果。
  function attempts(table: 'model_attempts' | 'tool_attempts'): Row[] {
    if (mode !== 'details')
      return []

    return db.prepare(`
      SELECT a.* FROM ${table} a JOIN steps s ON s.id = a.step_id
      JOIN session_turns t ON t.id = s.turn_id WHERE ${filter}
      ORDER BY a.attempt_no
    `).all(...params)
  }

  return {
    turns,
    steps,
    messages,
    calls,
    modelAttempts: attempts('model_attempts'),
    toolAttempts: attempts('tool_attempts'),
  }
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

export function readSessionState(db: DatabaseSync, sessionId: string) {
  const row = db.prepare(`
    SELECT s.profile_id, s.model_provider, s.model_id, t.turn_no, active.id AS pause_id,
      EXISTS (
        SELECT 1
        FROM steps p
        JOIN tool_calls c ON c.step_id = p.id
        WHERE p.turn_id = t.id AND c.status = 'started'
      ) AS has_unconfirmed_tool
    FROM sessions s
    LEFT JOIN turns t ON t.session_id = s.id AND t.reason IS NULL
    LEFT JOIN turn_pauses active ON active.turn_id = t.id AND active.closed_at IS NULL
    WHERE s.id = ?
  `).get(sessionId)

  if (!row)
    throw new Error('会话不存在')

  return {
    profileId: profileIdSchema.parse(row.profile_id),
    model: modelRefSchema.parse(modelFields(row)),

    assertCanOpen(ref?: PauseRef): void {
      if (ref) {
        if (ref.sessionId !== sessionId || row.pause_id !== ref.pauseId)
          throw new TurnConflictError('暂停请求不存在或已失效')

        return
      }

      if (row.turn_no !== null) {
        const issue = row.has_unconfirmed_tool
          ? '工具结果未知'
          : '轮次尚未结束'
        throw new IncompleteTurnError(`第 ${row.turn_no} 条记录需要核对，${issue}，已暂停该会话`)
      }
    },
  }
}

function restoreHistory(rows: ReturnType<typeof readRows>): HistoryTurn[] {
  return groupHistory(rows).map(({ turn, userMessage, steps }) =>
    historyTurnSchema.parse({
      id: turn.id,
      userMessage,
      steps: steps.map(item => item.messages),
    }))
}

export async function loadStartContext(db: DatabaseSync, id: string, profileId: string): Promise<StartTurnContext> {
  const { model, rows } = readTransaction(db, () => {
    const session = readSessionState(db, id)
    session.assertCanOpen()
    if (session.profileId !== profileId)
      throw new TurnConflictError('会话的 Profile 已变化，请重新打开会话后再试')

    return {
      model: session.model,
      rows: readRows(db, id, 'context'),
    }
  })

  const history = restoreHistory(rows)

  return { model, history, lastTurnId: history.at(-1)?.id ?? null }
}

function snapshotFields(turn: Row) {
  return {
    model: modelFields(turn),
    instructions: turn.instructions,
    toolPolicies: decode(turn.tool_policies_json),
    maxSteps: turn.max_steps,
  }
}

type ResumeHistory = Pick<
  ResumeTurnContext,
  'snapshot' | 'history' | 'userMessage' | 'completedSteps' | 'resumeStep' | 'unusedSupplementCount'
>

// 暂停步骤仅还原模型消息，本地结果由执行计划按原调用顺序追加一次。
export function readResumeHistory(db: DatabaseSync, pause: TurnPause): ResumeHistory {
  const { sessionId, turnId, stepNo } = pause
  const [current] = groupHistory(readRows(db, sessionId, { turnId }))
  if (!current || current.steps.length !== stepNo)
    throw new TurnConflictError('待恢复轮次或步骤已变化')

  const snapshot = turnSnapshotSchema.parse(snapshotFields(current.turn))
  const completedSteps: Step[] = []
  let resumeStep: StoredResumeStep | undefined

  for (const [index, { step, messages }] of current.steps.entries()) {
    const paused = index + 1 === stepNo
    if (step.step_no !== index + 1)
      throw new Error('步骤顺序不一致')

    if (paused && pause.reason === 'model-interruption') {
      const hasResponse = step.finish_reason !== null
        || step.interruption !== null
        || messages.model.messages.length > 0

      if (hasResponse)
        throw new Error('模型请求已有保存的响应')

      resumeStep = {
        type: 'retry-model',
        supplements: z.array(userModelMessageSchema).parse(messages.supplements),
      }

      continue
    }

    const restored = storedStepSchema.parse(stepDetails(step, messages))
    const { model, supplements } = restored
    if (model.status !== 'responded'
      || (model.finishReason !== 'tool-calls' && model.finishReason !== 'stop')) {
      throw new Error('待恢复轮次包含无法继续的模型调用')
    }

    if (!paused) {
      completedSteps.push(restored)
      continue
    }
    if (model.finishReason !== 'tool-calls')
      throw new Error('暂停步骤缺少工具调用')

    resumeStep = {
      type: 'tools',
      step: {
        supplements,
        model: { ...model, finishReason: 'tool-calls' },
      },
    }
  }

  if (!resumeStep || stepNo > snapshot.maxSteps)
    throw new Error('暂停步骤不符合原轮次的执行条件')

  return {
    snapshot,
    completedSteps,
    resumeStep,
    history: restoreHistory(readRows(db, sessionId, 'context')),
    userMessage: userModelMessageSchema.parse(current.userMessage),
    unusedSupplementCount: z.int().nonnegative().parse(current.turn.unused_supplement_count),
  }
}

export async function readSqliteTurns(db: DatabaseSync, id: string): Promise<SavedTurn[]> {
  const rows = readTransaction(db, () => {
    if (!db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(id))
      throw new Error('会话不存在')

    return readRows(db, id, 'details')
  })

  const models = Map.groupBy(rows.modelAttempts, row => row.step_id)
  const tools = new Map<SQLOutputValue | undefined, Map<SQLOutputValue | undefined, Row[]>>()

  for (const [stepId, attempts] of Map.groupBy(rows.toolAttempts, row => row.step_id))
    tools.set(stepId, Map.groupBy(attempts, row => row.call_id))

  return groupHistory(rows).map(({ turn, userMessage, steps }) => savedTurnSchema.parse({
    id: turn.id,
    userMessage,
    ownerSessionId: turn.session_id,
    turnNo: turn.turn_no,
    ...snapshotFields(turn),
    reason: turn.reason,
    text: turn.final_text,
    unusedSupplementCount: turn.unused_supplement_count,
    steps: steps.map(({ step, messages, calls }) => ({
      stepNo: step.step_no,
      ...stepDetails(step, messages),
      modelAttempts: models.get(step.id)?.map(attempt => ({
        attemptNo: attempt.attempt_no,
        status: attempt.status,
        startedAt: attempt.started_at,
        finishedAt: attempt.finished_at,
        partialText: attempt.partial_text,
      })) ?? [],

      localCalls: calls.map(call => ({
        attempts: tools.get(step.id)?.get(call.call_id)?.map(attempt => ({
          attemptNo: attempt.attempt_no,
          reason: attempt.reason,
          status: attempt.status,
          startedAt: attempt.started_at,
          finishedAt: attempt.finished_at,
          resumedPauseId: attempt.resumed_pause_id,
          approvalRequestId: attempt.approval_id,
          ...(attempt.output_json !== null && {
            output: decode(attempt.output_json),
          }),
        })) ?? [],

        toolCallId: call.call_id,
        toolName: call.tool_name,
        outcome: call.status,
      })),
    })),
  }))
}
