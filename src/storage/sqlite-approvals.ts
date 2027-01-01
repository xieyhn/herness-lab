import type { DatabaseSync } from 'node:sqlite'
import type { ApprovalReply } from '../agent/approvals.ts'
import type { PauseRef } from '../agent/pauses.ts'
import { TurnConflictError } from '../agent/store.ts'
import { writeTransaction } from './sqlite-transaction.ts'

export async function decideApproval(
  db: DatabaseSync,
  ref: PauseRef,
  reply: ApprovalReply,
): Promise<void> {
  writeTransaction(db, () => {
    const result = db.prepare(`
      UPDATE tool_approvals
      SET decision = ?,
          decided_by = ?,
          comment = ?,
          decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE id = ?
        AND pause_id = ?
        AND decision IS NULL
        AND EXISTS (
          SELECT 1
          FROM turn_pauses p
          JOIN turns t ON t.id = p.turn_id
          JOIN tool_calls c ON c.step_id = p.step_id
          WHERE p.id = tool_approvals.pause_id
            AND c.call_id = tool_approvals.call_id
            AND c.permission <> 'deny'
            AND c.status <> 'skipped'
            AND p.reason = 'tool-approval'
            AND p.status = 'waiting'
            AND t.session_id = ?
            AND t.reason IS NULL
        )
    `).run(
      reply.decision,
      reply.decidedBy,
      reply.comment ?? null,
      reply.id,
      ref.pauseId,
      ref.sessionId,
    )

    if (result.changes !== 1)
      throw new TurnConflictError('审批请求不存在、已答复或已失效')

    db.prepare(`
      UPDATE turn_pauses
      SET status = 'ready'
      WHERE id = ? AND status = 'waiting'
        AND NOT EXISTS (
          SELECT 1
          FROM tool_approvals
          WHERE pause_id = turn_pauses.id AND decision IS NULL
        )
    `).run(ref.pauseId)
  })
}
