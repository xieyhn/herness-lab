import type { DatabaseSync } from 'node:sqlite'
import type { ToolProgress } from '../agent/store.ts'
import type { ToolCallPlan } from '../agent/tool-plan.ts'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { deniedOutput } from '../agent/tool-plan.ts'

export function createSqliteToolWriter(db: DatabaseSync) {
  const plan = db.prepare(`
    INSERT INTO tool_calls (
      step_id,
      call_id,
      position,
      tool_name,
      input_json,
      permission,
      permission_reason,
      status,
      output_json
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)

  const request = db.prepare(`
    INSERT INTO tool_approvals (
      id,
      step_id,
      call_id
    )
    VALUES (?, ?, ?)
  `)

  const start = db.prepare(`
    UPDATE tool_calls
    SET status = 'started'
    WHERE step_id = ?
      AND call_id = ?
      AND status = 'planned'
      AND EXISTS (
        SELECT 1
        FROM steps
        WHERE id = tool_calls.step_id
          AND finish_reason = 'tool-calls'
          AND pause_reason IS NULL
      )
      AND (
        permission = 'allow'
        OR (
          permission = 'ask'
          AND EXISTS (
            SELECT 1
            FROM tool_approvals a
            WHERE a.step_id = tool_calls.step_id
              AND a.call_id = tool_calls.call_id
              AND a.decision = 'approved'
          )
        )
      )
  `)

  const complete = db.prepare(`
    UPDATE tool_calls SET status = :outcome, output_json = :output
    WHERE step_id = :stepId AND call_id = :callId
      AND (status = 'started' OR (status = 'planned' AND :outcome = 'skipped'))
      AND EXISTS (
        SELECT 1 FROM steps WHERE id = tool_calls.step_id AND pause_reason IS NULL
      )
  `)

  function planCalls(
    stepId: number | bigint,
    toolCallPlans: ToolCallPlan[],
    paused: boolean,
  ) {
    for (const [position, { call, decision }] of toolCallPlans.entries()) {
      const denied = decision.action === 'deny'
      const input = JSON.stringify(call.input)
      // 已转换的参数要能原样交给恢复后的工具，例如 Date 不能在重开后变成字符串。
      if (paused && !denied && !isDeepStrictEqual(JSON.parse(input), call.input))
        throw new Error('等待审批的工具参数必须能无损保存为 JSON')

      plan.run(
        stepId,
        call.toolCallId,
        position,
        call.toolName,
        input,
        decision.action,
        decision.action === 'allow'
          ? null
          : decision.reason,
        denied ? 'skipped' : 'planned',
        denied
          ? JSON.stringify(deniedOutput())
          : null,
      )

      if (decision.action === 'ask') {
        request.run(
          randomUUID(),
          stepId,
          call.toolCallId,
        )
      }
    }
  }

  function recordTool(stepId: number | bigint, event: ToolProgress) {
    const result = event.type === 'tool-start'
      ? start.run(stepId, event.toolCallId)
      : complete.run({
          stepId,
          callId: event.toolCallId,
          outcome: event.outcome,
          output: JSON.stringify(event.output),
        })

    if (result.changes !== 1)
      throw new Error('工具调用不存在或当前状态不允许此操作')
  }

  return { planCalls, recordTool }
}
