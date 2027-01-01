import type { UserModelMessage } from 'ai'
import type { DatabaseSync } from 'node:sqlite'
import type { ModelEnd, TurnRecorder, TurnSnapshot, TurnStarted } from '../agent/store.ts'
import { buildModelMessages } from '../agent/messages.ts'
import { createSqliteStepWriter } from './sqlite-steps.ts'
import { createSqliteToolWriter } from './sqlite-tools.ts'
import { writeTransaction } from './sqlite-transaction.ts'
import { commitTurnEnd } from './sqlite-turn-end.ts'

interface ActiveStep {
  id: number | bigint
  modelOffset: number
}

interface RecorderOptions {
  sessionId: string
  profileId: string
  userMessage: UserModelMessage
  snapshot: TurnSnapshot
  assertOwner: () => void
  onStart: TurnStarted
  source: { type: 'new', lastTurnId: number | null } | {
    type: 'resume'
    turnId: number
    stepId: number
    pauseId: string
    modelOffset: number
  }
}

export function createSqliteTurnRecorder(db: DatabaseSync, options: RecorderOptions): TurnRecorder {
  const { sessionId, profileId, userMessage, snapshot, assertOwner, onStart, source } = options
  const resume = source.type === 'resume'
    ? source
    : undefined
  const beginStep = createSqliteStepWriter(
    db,
    sessionId,
    profileId,
    userMessage,
    snapshot,
    source.type === 'new'
      ? source.lastTurnId
      : null,
    resume?.pauseId,
  )

  const { planCalls, recordTool } = createSqliteToolWriter(db, resume?.pauseId)

  const updateStep = db.prepare(`
    UPDATE steps
    SET
      input_count = ?,
      response_text = ?,
      finish_reason = ?,
      interruption = ?,
      has_pending_supplements = ?,
      http_status = ?,
      input_tokens = ?,
      output_tokens = ?,
      total_tokens = ?,
      usage_details_json = ?
    WHERE id = ?
      AND finish_reason IS NULL
      AND interruption IS NULL
      AND EXISTS (SELECT 1 FROM running_turns WHERE id = steps.turn_id AND resumed_pause_id IS ?)
  `)

  const checkpoint = db.prepare(`
    UPDATE model_attempts
    SET partial_text = partial_text || ?
    WHERE step_id = ?
      AND status = 'started'
      AND EXISTS (
        SELECT 1
        FROM steps s
        JOIN running_turns t ON t.id = s.turn_id
        WHERE s.id = model_attempts.step_id AND t.resumed_pause_id IS ?
      )
  `)

  const insertMessage = db.prepare(`
    INSERT INTO messages (
      step_id,
      position,
      source,
      message_json
    )
    VALUES (?, ?, 'model', ?)
  `)

  function saveModelCall(active: ActiveStep, event: ModelEnd): void {
    const { model, toolCallPlans, pauseId, unusedSupplementCount, hasPendingSupplements } = event
    const { usage } = model

    const details = usage
      ? JSON.stringify({
          inputTokenDetails: usage.inputTokenDetails,
          outputTokenDetails: usage.outputTokenDetails,
          raw: usage.raw,
        })
      : null

    writeTransaction(db, () => {
      const result = updateStep.run(
        model.inputCount,
        model.text,
        model.status === 'responded'
          ? model.finishReason
          : null,
        model.status === 'responded'
          ? null
          : model.status,
        Number(hasPendingSupplements),
        model.status === 'request-failed'
          ? model.httpStatus ?? null
          : null,
        usage?.inputTokens ?? null,
        usage?.outputTokens ?? null,
        usage?.totalTokens ?? null,
        details,
        active.id,
        resume?.pauseId ?? null,
      )

      if (result.changes !== 1)
        throw new Error('步骤不存在或已有模型响应')

      const saved = db.prepare(`
        UPDATE model_attempts
        SET status = ?, finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), partial_text = ''
        WHERE step_id = ? AND status = 'started'
      `).run(model.status, active.id)
      if (saved.changes !== 1)
        throw new Error('模型请求没有对应的执行尝试')

      for (const [index, message] of buildModelMessages(model).entries()) {
        insertMessage.run(
          active.id,
          active.modelOffset + index,
          JSON.stringify(message),
        )
      }

      if (pauseId) {
        const inserted = db.prepare(`
          INSERT INTO turn_pauses (id, turn_id, step_id, reason, status)
          SELECT ?, turn_id, id, 'tool-approval', 'waiting'
          FROM steps WHERE id = ? AND finish_reason = 'tool-calls'
        `).run(pauseId, active.id)
        if (inserted.changes !== 1)
          throw new Error('无法为该步骤创建审批暂停')
      }

      if (unusedSupplementCount > 0) {
        const saved = db.prepare(`
          UPDATE turns SET unused_supplement_count = ?
          WHERE id = (SELECT turn_id FROM steps WHERE id = ?) AND reason IS NULL
        `).run(unusedSupplementCount, active.id)
        if (saved.changes !== 1)
          throw new Error('无法保存本轮未使用的补充消息数量')
      }

      planCalls(active.id, toolCallPlans, pauseId ?? undefined)
    })
  }

  let turnId: number | bigint | undefined = resume?.turnId
  let active: ActiveStep | undefined = resume
    ? { id: resume.stepId, modelOffset: resume.modelOffset }
    : undefined

  function notifyStarted(id: number | bigint): void {
    onStart(Number(id), () => {
      assertOwner()
      db.prepare(`
        UPDATE turns
        SET cancel_requested = 1
        WHERE id = ?
          AND EXISTS (
            SELECT 1 FROM running_turns
            WHERE id = turns.id AND resumed_pause_id IS ?
          )
      `).run(id, resume?.pauseId ?? null)
    })
  }

  if (resume)
    notifyStarted(resume.turnId)

  const record: TurnRecorder['record'] = async (event) => {
    assertOwner()
    if (event.type === 'step-start') {
      const ids = beginStep(turnId, event)

      if (turnId === undefined)
        notifyStarted(ids.turnId)

      turnId = ids.turnId

      active = {
        id: ids.stepId,
        modelOffset: event.supplements.length,
      }

      return Number(turnId)
    }

    if (!active || turnId === undefined)
      throw new Error(`没有正在执行的步骤`)

    if (event.type === 'model-delta') {
      const saved = checkpoint.run(
        event.text,
        active.id,
        resume?.pauseId ?? null,
      )

      if (saved.changes !== 1)
        throw new Error('模型请求已失效')
    }
    else if (event.type === 'model-end') {
      saveModelCall(active, event)
    }
    else {
      recordTool(active.id, event)
    }

    return Number(turnId)
  }

  const finish: TurnRecorder['finish'] = async (turn) => {
    assertOwner()
    if (turnId === undefined) {
      if (turn.reason === 'aborted')
        return turn
      throw new Error(`轮次尚未开始`)
    }

    return commitTurnEnd(db, turnId, turn, {
      type: 'execution',
      resumedPauseId: resume?.pauseId ?? null,
    })
  }

  return {
    record,
    finish,
  }
}
