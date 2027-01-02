import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type { PauseRef, TurnPause } from '../agent/pauses.ts'
import type { StoredToolCall } from '../agent/store.ts'
import { isDeepStrictEqual } from 'node:util'
import z from 'zod'
import { hasPendingApproval, recordedToolCallSchema } from '../agent/approvals.ts'
import { storedToolStatus, turnPauseSchema } from '../agent/pauses.ts'
import { localToolResultsSchema, TurnConflictError } from '../agent/store.ts'

export interface ActivePause {
  stepId: number
  pause: TurnPause
  cancelRequested: boolean
  calls: StoredToolCall[]
}

function readStoredCall(row: Record<string, SQLOutputValue>): StoredToolCall {
  const recorded = recordedToolCallSchema.parse({
    toolCallId: row.call_id,
    toolName: row.tool_name,
    input: JSON.parse(z.string().parse(row.input_json)),
    hasSideEffects: row.has_side_effects === 1,
    ...(row.preview !== null && { preview: row.preview }),
    permission: row.permission,
    permissionReason: row.permission_reason,
    approvalRequest: row.id === null
      ? null
      : {
          id: row.id,
          purpose: row.purpose,
          requestedAt: row.requested_at,
          decision: row.decision,
          decidedBy: row.decided_by,
          decidedAt: row.decided_at,
          comment: row.comment,
        },
  })

  const call: StoredToolCall = {
    ...recorded,
    status: storedToolStatus.parse(row.status),
  }
  if (row.recovery_data_json !== null)
    call.recoveryData = z.json().parse(JSON.parse(z.string().parse(row.recovery_data_json)))

  if (row.model_visible_output_json !== null) {
    const [result] = localToolResultsSchema.parse([
      {
        type: 'tool-result',
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        output: JSON.parse(z.string().parse(row.model_visible_output_json)),
      },
    ])
    if (!result)
      throw new Error('已完成的工具调用缺少结果')

    call.modelVisibleOutput = result.output
  }

  return call
}

export function readActivePause(db: DatabaseSync, sessionId: string): ActivePause | null {
  // 保留每项调用最近一次审批，只有当前暂停下的申请可以答复。
  const rows = db.prepare(`
    SELECT
      t.cancel_requested,
      p.id AS pause_id,
      p.turn_id,
      p.step_id,
      p.status AS pause_status,
      p.reason,
      p.created_at,
      s.step_no,
      h.profile_id,
      c.call_id,
      c.tool_name,
      c.input_json,
      c.permission,
      c.permission_reason,
      c.status,
      c.has_side_effects,
      c.recovery_data_json,
      c.preview,
      c.model_visible_output_json,
      (SELECT count(*) FROM model_attempts WHERE step_id = s.id) AS attempt_count,
      a.id,
      a.purpose,
      a.requested_at,
      a.decision,
      a.decided_by,
      a.decided_at,
      a.comment
    FROM turns t
    JOIN sessions h ON h.id = t.session_id
    JOIN turn_pauses p ON p.turn_id = t.id AND p.closed_at IS NULL
    JOIN steps s ON s.id = p.step_id
    LEFT JOIN tool_calls c ON c.step_id = s.id
    LEFT JOIN current_tool_approvals a
      ON a.step_id = c.step_id AND a.call_id = c.call_id
    WHERE t.session_id = ? AND t.reason IS NULL
    ORDER BY c.position
  `).all(sessionId)

  const first = rows[0]
  if (!first)
    return null

  const calls = rows.filter(row => row.call_id !== null).map(readStoredCall)
  const pause = turnPauseSchema.parse({
    pauseId: first.pause_id,
    sessionId,
    turnId: first.turn_id,
    stepNo: first.step_no,
    profileId: first.profile_id,
    createdAt: first.created_at,
    status: first.pause_status,
    reason: first.reason,
    calls,
    attemptCount: first.attempt_count,
  })

  const waiting = pause.status === 'waiting'
  if (pause.reason === 'tool-approval') {
    if (pause.calls.some(hasPendingApproval) !== waiting)
      throw new Error('暂停步骤的工具审批状态不一致')
  }
  else if (calls.some(hasPendingApproval)) {
    throw new Error('中断记录仍有待答复的审批')
  }

  return {
    pause,
    cancelRequested: first.cancel_requested === 1,
    calls,
    stepId: z.int().positive().parse(first.step_id),
  }
}

export function requireActivePause(db: DatabaseSync, ref: PauseRef): ActivePause {
  const active = readActivePause(db, ref.sessionId)
  if (!active || active.pause.pauseId !== ref.pauseId)
    throw new TurnConflictError('暂停不存在或已失效')

  return active
}

// 异步复核期间可能发生取消或其他执行方接手。必须在提交事务内再次核对。
export function recheckPause(db: DatabaseSync, original: ActivePause): void {
  if (!isDeepStrictEqual(requireActivePause(db, original.pause), original))
    throw new TurnConflictError('暂停、调用或审批记录已变化')
}

export function closePause(db: DatabaseSync, pause: TurnPause, status: 'resumed' | 'cancelled'): void {
  const result = db.prepare(`
    UPDATE turn_pauses
    SET status = ?, closed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE id = ? AND status = ?
  `).run(status, pause.pauseId, pause.status)
  if (result.changes !== 1)
    throw new TurnConflictError('暂停已被处理')
}
