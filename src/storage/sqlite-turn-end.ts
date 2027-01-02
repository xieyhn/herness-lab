import type { DatabaseSync } from 'node:sqlite'
import type { TurnEnd } from '../agent/step-completion.ts'
import { TurnConflictError } from '../agent/store.ts'

type CompletionSource
  = { type: 'execution', resumedPauseId: string | null }
    | { type: 'repair' }

// 执行方须持有最近一次接手凭据。修复事务已确认原执行方退出，沿用已保存的补充计数。
export function commitTurnEnd(
  db: DatabaseSync,
  turnId: number | bigint,
  end: TurnEnd,
  source: CompletionSource,
): TurnEnd {
  const saved = db.prepare(`
    UPDATE turns
    SET reason = CASE WHEN cancel_requested = 1 THEN 'aborted' ELSE :reason END,
        final_text = :text,
        unused_supplement_count = :unused
    WHERE id = :turnId
      AND EXISTS (
        SELECT 1 FROM running_turns
        WHERE id = turns.id AND (:repair = 1 OR resumed_pause_id IS :pauseId)
      )
      AND EXISTS (SELECT 1 FROM steps WHERE turn_id = turns.id)
      AND NOT EXISTS (
        SELECT 1 FROM steps s
        LEFT JOIN tool_calls c ON c.step_id = s.id
        WHERE s.turn_id = turns.id
          AND (
            (s.finish_reason IS NULL AND s.interruption IS NULL)
            OR (c.call_id IS NOT NULL AND c.model_visible_output_json IS NULL)
          )
      )
    RETURNING cancel_requested
  `).get({
    reason: end.reason,
    text: end.text,
    unused: end.unusedSupplementCount,
    turnId,
    repair: Number(source.type === 'repair'),
    pauseId: source.type === 'execution'
      ? source.resumedPauseId
      : null,
  })
  if (!saved)
    throw new TurnConflictError('无法结束轮次，请核对执行权、步骤和工具记录')

  return saved.cancel_requested === 1
    ? { ...end, reason: 'aborted' }
    : end
}
