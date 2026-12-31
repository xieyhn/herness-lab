import type { DatabaseSync } from 'node:sqlite'
import type { ApprovalReply, PausedTurnRef, StepApprovalDetails } from '../agent/approvals.ts'
import type { ResumeTurnContext, TurnRecorder } from '../agent/store.ts'
import { isDeepStrictEqual } from 'node:util'
import z from 'zod'
import { hasPendingApproval, stepApprovalDetailsSchema } from '../agent/approvals.ts'
import { TurnConflictError } from '../agent/store.ts'
import { deniedOutput } from '../agent/tool-plan.ts'
import { readResumeHistory } from './sqlite-history.ts'
import { createSqliteTurnRecorder } from './sqlite-recorder.ts'
import { createSqliteToolWriter } from './sqlite-tools.ts'
import { readTransaction, writeTransaction } from './sqlite-transaction.ts'

function readPausedStepApprovals(db: DatabaseSync, sessionId: string) {
  const rows = db.prepare(`
    SELECT t.id AS turn_id, s.id AS step_id, s.step_no, h.profile_id,
           c.call_id, c.tool_name, c.input_json, c.permission, c.permission_reason, c.status,
           a.id, a.requested_at, a.decision, a.decided_by, a.decided_at, a.comment
    FROM turns t
    JOIN sessions h ON h.id = t.session_id
    JOIN steps s ON s.turn_id = t.id
    JOIN tool_calls c ON c.step_id = s.id
    LEFT JOIN tool_approvals a ON a.step_id = c.step_id AND a.call_id = c.call_id
    WHERE t.session_id = ? AND t.reason IS NULL AND s.pause_reason = 'tool-approval'
    ORDER BY c.position
  `).all(sessionId)
  const first = rows[0]
  if (!first)
    return null

  const calls = rows.map((row) => {
    const status = row.permission === 'deny'
      ? 'skipped'
      : 'planned'
    if (row.step_id !== first.step_id || row.status !== status)
      throw new Error('暂停步骤的工具状态不一致，无法恢复')

    return {
      toolCallId: row.call_id,
      toolName: row.tool_name,
      input: JSON.parse(z.string().parse(row.input_json)),
      permission: row.permission,
      permissionReason: row.permission_reason,
      approvalRequest: row.id === null
        ? null
        : {
            id: row.id,
            requestedAt: row.requested_at,
            decision: row.decision,
            decidedBy: row.decided_by,
            decidedAt: row.decided_at,
            comment: row.comment,
          },
    }
  })

  const details = stepApprovalDetailsSchema.parse({
    type: 'tool-approval',
    sessionId,
    turnId: first.turn_id,
    stepNo: first.step_no,
    profileId: first.profile_id,
    calls,
  })
  return {
    details,
    stepId: z.int().positive().parse(first.step_id),
  }
}

export async function getStepApprovalDetails(db: DatabaseSync, sessionId: string): Promise<StepApprovalDetails | null> {
  return readPausedStepApprovals(db, sessionId)?.details ?? null
}

export async function decideApproval(db: DatabaseSync, sessionId: string, reply: ApprovalReply) {
  const result = db.prepare(`
    UPDATE tool_approvals
    SET decision = ?, decided_by = ?, comment = ?,
        decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE id = ? AND decision IS NULL AND EXISTS (
      SELECT 1 FROM tool_calls c
      JOIN steps s ON s.id = c.step_id
      JOIN turns t ON t.id = s.turn_id
      WHERE c.step_id = tool_approvals.step_id AND c.call_id = tool_approvals.call_id
        AND c.permission = 'ask' AND c.status = 'planned'
        AND s.pause_reason = 'tool-approval'
        AND t.session_id = ? AND t.reason IS NULL
    )
  `).run(reply.decision, reply.decidedBy, reply.comment ?? null, reply.id, sessionId)

  if (result.changes !== 1)
    throw new TurnConflictError('审批请求不存在、已答复或已失效')
}

function requirePausedStepApprovals(db: DatabaseSync, ref: PausedTurnRef) {
  const active = readPausedStepApprovals(db, ref.sessionId)
  if (!active || active.details.turnId !== ref.turnId || active.details.stepNo !== ref.stepNo)
    throw new TurnConflictError('该轮次未在指定步骤等待审批')
  return active
}

// 在同一写事务中解除暂停并保存跳过的结果，其他连接无法看到中间状态。
function clearPause(db: DatabaseSync, stepId: number) {
  const result = db.prepare(`
    UPDATE steps SET pause_reason = NULL
    WHERE id = ? AND pause_reason = 'tool-approval'
  `).run(stepId)
  if (result.changes !== 1)
    throw new TurnConflictError('暂停步骤已被处理')
}

export async function cancelTurn(db: DatabaseSync, ref: PausedTurnRef): Promise<void> {
  writeTransaction(db, () => {
    const { stepId } = requirePausedStepApprovals(db, ref)
    clearPause(db, stepId)
    db.prepare(`
      UPDATE tool_calls SET status = 'skipped', output_json = ?
      WHERE step_id = ? AND status = 'planned'
    `).run(JSON.stringify({ type: 'error-text', value: '用户已停止' }), stepId)
    const result = db.prepare(`
      UPDATE turns SET reason = 'aborted', final_text = ''
      WHERE id = ? AND session_id = ? AND reason IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM steps s JOIN tool_calls c ON c.step_id = s.id
          WHERE s.turn_id = turns.id AND c.output_json IS NULL
        )
    `).run(ref.turnId, ref.sessionId)
    if (result.changes !== 1)
      throw new TurnConflictError('无法取消等待中的轮次')
  })
}

export async function loadResumeContext(
  db: DatabaseSync,
  sessionId: string,
  profileId: string,
  ref: PausedTurnRef,
): Promise<ResumeTurnContext> {
  const { details, stepId, context } = readTransaction(db, () => {
    const active = requirePausedStepApprovals(db, ref)
    if (active.details.profileId !== profileId || sessionId !== ref.sessionId)
      throw new TurnConflictError('会话归属已变化')
    if (active.details.calls.some(hasPendingApproval))
      throw new TurnConflictError('还有未答复的审批请求')
    return {
      ...active,
      context: readResumeHistory(db, ref),
    }
  })

  return {
    ...context,
    recordedToolCalls: details.calls,
    async claimPausedStep(toolCallIdsToSkip): Promise<TurnRecorder> {
      return writeTransaction(db, () => {
        // 权限复核可能异步等待。重新核对归属、参数和答复，防止取消或并发接手后误执行。
        const current = requirePausedStepApprovals(db, ref)
        if (current.stepId !== stepId || !isDeepStrictEqual(current.details, details))
          throw new TurnConflictError('审批或调用记录已变化')

        clearPause(db, stepId)
        const { recordTool } = createSqliteToolWriter(db)
        for (const toolCallId of toolCallIdsToSkip) {
          recordTool(stepId, {
            type: 'tool-end',
            toolCallId,
            outcome: 'skipped',
            output: deniedOutput(),
          })
        }

        return createSqliteTurnRecorder(
          db,
          sessionId,
          profileId,
          context.userMessage,
          context.snapshot,
          null,
          { turnId: ref.turnId, stepId },
        )
      })
    },
  }
}
