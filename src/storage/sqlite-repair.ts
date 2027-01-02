import type { DatabaseSync } from 'node:sqlite'
import type { PauseRef, TurnPause } from '../agent/pauses.ts'
import type { CancelOutcome } from '../agent/store.ts'
import { randomUUID } from 'node:crypto'
import z from 'zod'
import { decideTurnEnd } from '../agent/step-completion.ts'
import { finishReason } from '../agent/store.ts'
import { hasAllToolResults } from './sqlite-history.ts'
import { closePause, readActivePause, requireActivePause } from './sqlite-pauses.ts'
import { writeTransaction } from './sqlite-transaction.ts'
import { commitTurnEnd } from './sqlite-turn-end.ts'

const lastStepSchema = z.object({
  id: z.int().positive(),
  step_no: z.int().positive(),
  max_steps: z.int().positive(),
  cancel_requested: z.number(),
  unused_supplement_count: z.int().nonnegative(),
  has_pending_supplements: z.number(),
  finish_reason: finishReason.nullable(),
  interruption: z.enum(['aborted', 'request-failed']).nullable(),
  response_text: z.string().nullable(),
  attempt_status: z.enum([
    'started',
    'interrupted',
    'responded',
    'aborted',
    'request-failed',
  ]),
})

type LastStep = z.infer<typeof lastStepSchema>

function readLastStep(db: DatabaseSync, sessionId: string, turnId: number): LastStep {
  const row = db.prepare(`
    SELECT s.id, s.step_no, s.finish_reason, s.interruption, s.response_text,
           s.has_pending_supplements, t.max_steps, t.cancel_requested, t.unused_supplement_count,
           (
             SELECT status FROM model_attempts WHERE step_id = s.id
             ORDER BY attempt_no DESC LIMIT 1
           ) AS attempt_status
    FROM turns t
    JOIN steps s ON s.turn_id = t.id
    WHERE t.id = ? AND t.session_id = ? AND t.reason IS NULL
    ORDER BY s.step_no DESC
    LIMIT 1
  `).get(turnId, sessionId)

  const step = lastStepSchema.parse(row)
  if (step.step_no > step.max_steps)
    throw new Error('步骤超出原轮次上限')

  const awaitingResponse = step.finish_reason === null && step.interruption === null
  if (awaitingResponse) {
    if (step.attempt_status !== 'started' && step.attempt_status !== 'interrupted')
      throw new Error('模型尝试已结束，但缺少对应响应')

    const savedResponseOrCall = db.prepare(`
      SELECT 1 FROM messages WHERE step_id = ? AND source = 'model'
      UNION ALL
      SELECT 1 FROM tool_calls WHERE step_id = ? LIMIT 1
    `).get(step.id, step.id)
    if (step.response_text !== null || savedResponseOrCall)
      throw new Error('中断的模型尝试已有响应或工具记录')
  }
  else if (step.response_text === null || step.attempt_status !== (step.interruption ?? 'responded')) {
    throw new Error('模型尝试与步骤响应不一致')
  }

  return step
}

function interruptAttempts(db: DatabaseSync, stepId: number): void {
  for (const table of ['model_attempts', 'tool_attempts']) {
    db.prepare(`
      UPDATE ${table}
      SET status = 'interrupted', finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE step_id = ? AND status = 'started'
    `).run(stepId)
  }
}

function pauseInterruptedStep(
  db: DatabaseSync,
  turnId: number,
  stepId: number,
  reason: 'model-interruption' | 'tool-interruption',
): void {
  db.prepare(`
    INSERT INTO turn_pauses (id, turn_id, step_id, reason, status)
    VALUES (?, ?, ?, ?, 'ready')
  `).run(randomUUID(), turnId, stepId, reason)
}

// 取消时只终止尚未执行的调用和中断的只读调用。写入可能已生效，须保留核对依据。
function stopRemainingWork(db: DatabaseSync, stepId: number): void {
  db.prepare(`
    UPDATE steps
    SET interruption = 'aborted', response_text = ''
    WHERE id = ? AND finish_reason IS NULL AND interruption IS NULL
  `).run(stepId)

  db.prepare(`
    UPDATE tool_calls
    SET status = 'skipped', model_visible_output_json = ?
    WHERE step_id = ?
      AND (status = 'planned' OR (status = 'started' AND has_side_effects = 0))
  `).run(JSON.stringify({ type: 'error-text', value: '用户已停止' }), stepId)
}

function settleCancellation(
  db: DatabaseSync,
  turnId: number,
  step: LastStep,
  pause?: TurnPause,
): void {
  stopRemainingWork(db, step.id)
  if (step.finish_reason === 'tool-calls' && !hasAllToolResults(db, step.id)) {
    if (!pause)
      pauseInterruptedStep(db, turnId, step.id, 'tool-interruption')
    return
  }

  if (pause)
    closePause(db, pause, 'cancelled')
  const end = decideTurnEnd({
    stepNo: step.step_no,
    maxSteps: step.max_steps,
    reason: step.finish_reason ?? 'aborted',
    text: step.response_text ?? '',
    cancelRequested: true,
    hasPendingSupplements: false,
    unusedSupplementCount: step.unused_supplement_count,
  })
  if (!end)
    throw new Error('取消后不能继续创建新步骤')
  commitTurnEnd(db, turnId, end, { type: 'repair' })
}

export async function cancelTurn(db: DatabaseSync, ref: PauseRef): Promise<CancelOutcome> {
  return writeTransaction(db, () => {
    const { pause } = requireActivePause(db, ref)
    const step = readLastStep(db, ref.sessionId, pause.turnId)
    db.prepare('UPDATE turns SET cancel_requested = 1 WHERE id = ?').run(pause.turnId)
    settleCancellation(db, pause.turnId, step, pause)

    const remaining = readActivePause(db, ref.sessionId)
    if (remaining)
      return { status: 'paused', pause: remaining.pause }

    return { status: 'finished', reason: 'aborted' }
  })
}

// 仅由已取得执行权的启动扫描或刚退出的原执行方调用。所有判断和修改共用一个快照。
export function repairInterruptedTurn(db: DatabaseSync, sessionId: string, turnId: number): void {
  writeTransaction(db, () => {
    const step = readLastStep(db, sessionId, turnId)
    const active = readActivePause(db, sessionId)
    if (active && active.stepId !== step.id)
      throw new Error('暂停与最后一步不一致')

    interruptAttempts(db, step.id)
    if (step.cancel_requested) {
      settleCancellation(db, turnId, step, active?.pause)
      return
    }

    const reason = step.interruption ?? step.finish_reason
    if (reason === null) {
      if (active && active.pause.reason !== 'model-interruption')
        throw new Error('模型中断与已有暂停不一致')
      if (!active)
        pauseInterruptedStep(db, turnId, step.id, 'model-interruption')
      return
    }

    const complete = reason !== 'tool-calls' || hasAllToolResults(db, step.id)
    if (active) {
      if (reason !== 'tool-calls' || active.pause.reason === 'model-interruption')
        throw new Error('暂停原因与步骤记录不一致')
      return
    }

    const end = complete && decideTurnEnd({
      stepNo: step.step_no,
      maxSteps: step.max_steps,
      reason,
      text: step.response_text ?? '',
      cancelRequested: false,
      hasPendingSupplements: step.has_pending_supplements === 1,
      unusedSupplementCount: step.unused_supplement_count,
    })
    if (end)
      commitTurnEnd(db, turnId, end, { type: 'repair' })
    else
      pauseInterruptedStep(db, turnId, step.id, 'tool-interruption')
  })
}

export function repairTurns(db: DatabaseSync): Map<string, number> {
  const failures = new Map<string, number>()
  const pending = db.prepare('SELECT id, session_id FROM turns WHERE reason IS NULL').all()
  for (const row of pending) {
    const sessionId = z.string().parse(row.session_id)
    const turnId = z.int().positive().parse(row.id)
    try {
      repairInterruptedTurn(db, sessionId, turnId)
    }
    catch {
      failures.set(sessionId, turnId)
    }
  }

  return failures
}
