import type { UserModelMessage } from 'ai'
import type { DatabaseSync } from 'node:sqlite'
import type { StepStart, TurnSnapshot } from '../agent/store.ts'
import { IncompleteTurnError } from '../agent/store.ts'
import { writeTransaction } from './sqlite-transaction.ts'

export async function checkSessionReady(
  db: DatabaseSync,
  sessionId: string,
) {
  const pending = db.prepare(`
    SELECT t.id, EXISTS (
      SELECT 1
      FROM steps s
      JOIN tool_calls c ON c.step_id = s.id
      WHERE s.turn_id = t.id
        AND c.outcome IS NULL
    ) AS has_unconfirmed_tool
    FROM turns t
    WHERE t.session_id = ?
      AND t.reason IS NULL
  `).get(sessionId)

  if (!pending)
    return

  const issue = pending.has_unconfirmed_tool
    ? '工具结果未知'
    : '轮次尚未结束'

  throw new IncompleteTurnError(
    `第 ${pending.id} 条记录需要核对，${issue}，已暂停该会话`,
  )
}

export function createSqliteStepWriter(
  db: DatabaseSync,
  sessionId: string,
  userMessage: UserModelMessage,
  snapshot: TurnSnapshot,
) {
  const insertTurn = db.prepare(`
    INSERT INTO turns (
      session_id,
      user_message_json,
      model_key,
      preset_key,
      model_id,
      instructions,
      tool_names_json
    )
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)

  const insertStep = db.prepare(`
    INSERT INTO steps(turn_id, step_no)
    SELECT t.id, :stepNo
    FROM turns t
    WHERE t.id = :turnId
      AND t.reason IS NULL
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
                AND c.outcome IS NULL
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
    return insertTurn.run(
      sessionId,
      JSON.stringify(userMessage),
      snapshot.modelKey,
      snapshot.presetKey,
      snapshot.modelId,
      snapshot.instructions,
      JSON.stringify(snapshot.toolNames),
    ).lastInsertRowid
  }

  let turnId: number | bigint | undefined

  return async function beginStep({ stepNo, supplements }: StepStart) {
    const ids = writeTransaction(db, () => {
      const currentTurnId = turnId ?? startTurn()

      const result = insertStep.run({ turnId: currentTurnId, stepNo })

      if (result.changes !== 1)
        throw new Error(`无法开始下一步，请核对轮次和上一步的状态`)

      const stepId = result.lastInsertRowid

      for (const [position, message] of supplements.entries()) {
        insertSupplement.run(stepId, position, JSON.stringify(message))
      }

      return {
        turnId: currentTurnId,
        stepId,
      }
    })

    // 在事务外复制，避免事务如果出现回滚导致 JS 变量值和数据库中不统一
    turnId = ids.turnId

    return ids
  }
}
