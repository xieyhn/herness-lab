import type { UserModelMessage } from 'ai'
import type { DatabaseSync } from 'node:sqlite'
import type { StepStart, TurnSnapshot } from '../agent/store.ts'
import { TurnConflictError } from '../agent/store.ts'
import { writeTransaction } from './sqlite-transaction.ts'

export function beginModelAttempt(db: DatabaseSync, stepId: number | bigint): void {
  db.prepare(`
    INSERT INTO model_attempts (step_id, attempt_no, status)
    SELECT ?, coalesce(max(attempt_no), 0) + 1, 'started'
    FROM model_attempts
    WHERE step_id = ?
  `).run(stepId, stepId)
}

export function createSqliteStepWriter(
  db: DatabaseSync,
  sessionId: string,
  profileId: string,
  userMessage: UserModelMessage,
  snapshot: TurnSnapshot,
  lastTurnId: number | null,
  resumedPauseId?: string,
) {
  const insertTurn = db.prepare(`
    WITH latest AS (
      SELECT id, turn_no
      FROM session_turns
      WHERE visible_session_id = :sessionId
      ORDER BY turn_no DESC
      LIMIT 1
    )
    INSERT INTO turns (
      session_id,
      turn_no,
      user_message_json,
      model_provider,
      model_id,
      instructions,
      max_steps,
      tool_policies_json
    )
    SELECT
      s.id,
      COALESCE(latest.turn_no, 0) + 1,
      :message,
      s.model_provider,
      s.model_id,
      :instructions,
      :maxSteps,
      :toolPolicies
    FROM sessions s
    LEFT JOIN latest ON TRUE
    WHERE s.id = :sessionId
      AND s.profile_id = :profileId
      AND s.model_provider = :provider AND s.model_id = :modelId
      AND latest.id IS :lastTurnId
  `)

  const insertStep = db.prepare(`
    INSERT INTO steps(turn_id, step_no, input_count)
    SELECT t.id, :stepNo, :inputCount
    FROM running_turns t
    WHERE t.id = :turnId
      AND t.resumed_pause_id IS :resumedPauseId
      AND :stepNo <= t.max_steps
      AND (
        :stepNo = 1
        OR EXISTS (
          SELECT 1
          FROM steps s
          WHERE s.turn_id = t.id
            AND s.step_no = :stepNo - 1
            AND s.finish_reason IS NOT NULL
            AND NOT EXISTS (
              SELECT 1
              FROM tool_calls c
              WHERE c.step_id = s.id
                AND c.model_visible_output_json IS NULL
            )
        )
      )
  `)

  const insertSupplement = db.prepare(`
    INSERT INTO messages(
      step_id,
      position,
      source,
      message_json
    )
    VALUES (?, ?, 'inbox', ?)
  `)

  function startTurn() {
    const result = insertTurn.run({
      sessionId,
      profileId,
      lastTurnId,
      message: JSON.stringify(userMessage),
      provider: snapshot.model.provider,
      modelId: snapshot.model.modelId,
      instructions: snapshot.instructions,
      maxSteps: snapshot.maxSteps,
      toolPolicies: JSON.stringify(snapshot.toolPolicies),
    })

    if (result.changes !== 1)
      throw new TurnConflictError('会话的 Profile、模型或历史已变化，请重新打开会话后再试')

    return result.lastInsertRowid
  }

  return function beginStep(
    turnId: number | bigint | undefined,
    { stepNo, supplements, inputCount }: StepStart,
  ) {
    return writeTransaction(db, () => {
      const currentTurnId = turnId ?? startTurn()
      const result = insertStep.run({
        turnId: currentTurnId,
        stepNo,
        inputCount,
        resumedPauseId: resumedPauseId ?? null,
      })

      if (result.changes !== 1)
        throw new Error('无法开始下一步，请核对轮次和上一步的状态')

      const stepId = result.lastInsertRowid
      beginModelAttempt(db, stepId)

      for (const [position, message] of supplements.entries()) {
        insertSupplement.run(stepId, position, JSON.stringify(message))
      }

      return { turnId: currentTurnId, stepId }
    })
  }
}
