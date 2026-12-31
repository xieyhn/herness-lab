import type { UserModelMessage } from 'ai'
import type { DatabaseSync } from 'node:sqlite'
import type { ModelEnd, TurnRecorder, TurnSnapshot } from '../agent/store.ts'
import { buildModelMessages } from '../agent/messages.ts'
import { createSqliteStepWriter } from './sqlite-steps.ts'
import { createSqliteToolWriter } from './sqlite-tools.ts'
import { writeTransaction } from './sqlite-transaction.ts'

interface ActiveStep {
  id: number | bigint
  modelOffset: number
}

export function createSqliteTurnRecorder(
  db: DatabaseSync,
  sessionId: string,
  profileId: string,
  userMessage: UserModelMessage,
  snapshot: TurnSnapshot,
  lastTurnId: number | null,
  resume?: { turnId: number, stepId: number },
): TurnRecorder {
  const beginStep = createSqliteStepWriter(
    db,
    sessionId,
    profileId,
    userMessage,
    snapshot,
    lastTurnId,
  )

  const { planCalls, recordTool } = createSqliteToolWriter(db)

  const updateStep = db.prepare(`
    UPDATE steps
    SET
      input_count = ?,
      finish_reason = ?,
      pause_reason = ?,
      interruption = ?,
      http_status = ?,
      input_tokens = ?,
      output_tokens = ?,
      total_tokens = ?,
      usage_details_json = ?
    WHERE id = ?
      AND finish_reason IS NULL
      AND interruption IS NULL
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

  const closeTurn = db.prepare(`
    UPDATE turns
    SET
      reason = ?,
      final_text = ?,
      unused_supplement_count = ?
    WHERE id = ?
      AND reason IS NULL
      AND EXISTS (
        SELECT 1
        FROM steps
        WHERE turn_id = turns.id
      )
      AND NOT EXISTS (
        SELECT 1
        FROM steps s
        WHERE s.turn_id = turns.id
          AND (
            s.pause_reason IS NOT NULL
            OR (
              s.finish_reason IS NULL
              AND s.interruption IS NULL
            )
            OR EXISTS (
              SELECT 1
              FROM tool_calls c
              WHERE c.step_id = s.id
                AND c.output_json IS NULL
            )
          )
      )
  `)

  function saveModelCall(active: ActiveStep, { model, toolCallPlans, pause }: ModelEnd): void {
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
        model.status === 'responded'
          ? model.finishReason
          : null,
        pause ? 'tool-approval' : null,
        model.status === 'responded'
          ? null
          : model.status,
        model.status === 'request-failed'
          ? model.httpStatus ?? null
          : null,
        usage?.inputTokens ?? null,
        usage?.outputTokens ?? null,
        usage?.totalTokens ?? null,
        details,
        active.id,
      )

      if (result.changes !== 1)
        throw new Error('步骤不存在或已有模型响应')

      for (const [index, message] of buildModelMessages(model).entries()) {
        insertMessage.run(
          active.id,
          active.modelOffset + index,
          JSON.stringify(message),
        )
      }

      planCalls(active.id, toolCallPlans, pause !== null)

      if (pause) {
        const saved = db.prepare(`
          UPDATE turns SET unused_supplement_count = ?
          WHERE id = (SELECT turn_id FROM steps WHERE id = ?) AND reason IS NULL
        `).run(pause.unusedSupplementCount, active.id)
        if (saved.changes !== 1)
          throw new Error('无法记录暂停轮次的补充消息数量')
      }
    })
  }

  let turnId: number | bigint | undefined = resume?.turnId
  let active: ActiveStep | undefined = resume
    ? { id: resume.stepId, modelOffset: 0 }
    : undefined

  const record: TurnRecorder['record'] = async (event) => {
    if (event.type === 'step-start') {
      const ids = beginStep(turnId, event)

      turnId = ids.turnId

      active = {
        id: ids.stepId,
        modelOffset: event.supplements.length,
      }

      return Number(turnId)
    }

    if (!active || turnId === undefined)
      throw new Error(`没有正在执行的步骤`)

    if (event.type === 'model-end')
      saveModelCall(active, event)
    else
      recordTool(active.id, event)

    return Number(turnId)
  }

  const finish: TurnRecorder['finish'] = async (turn) => {
    if (turnId === undefined) {
      if (turn.reason === 'aborted')
        return
      throw new Error(`轮次尚未开始`)
    }

    const result = closeTurn.run(
      turn.reason,
      turn.text,
      turn.unusedSupplementCount,
      turnId,
    )

    if (result.changes !== 1)
      throw new Error(`无法结束轮次，请核对步骤和工具记录`)
  }

  return { record, finish }
}
