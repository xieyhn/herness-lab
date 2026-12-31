import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type { PausedStep, Step } from '../agent/agent-loop.ts'
import type { PausedTurnRef } from '../agent/approvals.ts'
import type { HistoryTurn, ResumeTurnContext, SavedTurn, StartTurnContext } from '../agent/store.ts'
import { userModelMessageSchema } from 'ai'
import z from 'zod'
import { modelRefSchema } from '../agent/model-catalog.ts'
import { historyTurnSchema, IncompleteTurnError, profileIdSchema, savedTurnSchema, storedStepSchema, TurnConflictError, turnSnapshotSchema } from '../agent/store.ts'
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
    output: decode(call.output_json),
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
    SELECT c.step_id, c.call_id, c.tool_name, c.output_json${detailed ? ', c.status' : ''}
    FROM tool_calls c
    JOIN steps s ON s.id = c.step_id
    JOIN session_turns t ON t.id = s.turn_id
    WHERE ${filter} AND s.pause_reason IS NULL
    ORDER BY t.turn_no, s.step_no, c.position
  `).all(...params)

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

export function readSessionState(db: DatabaseSync, sessionId: string) {
  const row = db.prepare(`
    SELECT s.profile_id, s.model_provider, s.model_id, t.turn_no, t.id AS turn_id,
      (SELECT step_no FROM steps WHERE turn_id = t.id AND pause_reason = 'tool-approval') AS paused_step,
      EXISTS (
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

  return {
    profileId: profileIdSchema.parse(row.profile_id),
    model: modelRefSchema.parse(modelFields(row)),
    assertCanOpen(resumeRef?: PausedTurnRef) {
      if (resumeRef) {
        if (row.turn_id !== resumeRef.turnId || row.paused_step !== resumeRef.stepNo || resumeRef.sessionId !== sessionId)
          throw new TurnConflictError('目标轮次没有在指定步骤等待审批')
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

// 暂停步只还原模型消息，所有本地结果在恢复调度后按原顺序统一追加。
export function readResumeHistory(db: DatabaseSync, ref: PausedTurnRef): Omit<ResumeTurnContext, 'claimPausedStep' | 'recordedToolCalls'> {
  const { sessionId, turnId, stepNo } = ref
  const [current] = groupHistory(readRows(db, sessionId, { turnId }))
  if (!current || current.steps.length !== stepNo)
    throw new TurnConflictError('待恢复轮次或步骤已变化')

  const snapshot = turnSnapshotSchema.parse(snapshotFields(current.turn))
  const completedSteps: Step[] = []
  let pausedStep: PausedStep | undefined
  for (const [index, { step, messages }] of current.steps.entries()) {
    const paused = index + 1 === stepNo
    if (step.step_no !== index + 1 || paused !== (step.pause_reason === 'tool-approval'))
      throw new Error('步骤顺序或暂停状态不一致')

    const restored = storedStepSchema.parse(stepDetails(step, messages))
    const { model, supplements } = restored
    if (model.status !== 'responded' || (model.finishReason !== 'tool-calls' && model.finishReason !== 'stop'))
      throw new Error('待恢复轮次包含无法继续的模型调用')

    if (!paused) {
      completedSteps.push(restored)
      continue
    }
    if (model.finishReason !== 'tool-calls')
      throw new Error('暂停步骤缺少工具调用')

    pausedStep = {
      supplements,
      model: { ...model, finishReason: model.finishReason },
    }
  }
  if (!pausedStep || stepNo > snapshot.maxSteps)
    throw new Error('暂停步骤不符合原轮次的执行条件')

  return {
    snapshot,
    completedSteps,
    pausedStep,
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
      localCalls: calls.map(call => ({
        toolCallId: call.call_id,
        toolName: call.tool_name,
        outcome: call.status,
      })),
    })),
  }))
}
