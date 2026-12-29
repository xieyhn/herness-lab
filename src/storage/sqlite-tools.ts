import type { ToolCallPart } from 'ai'
import type { DatabaseSync } from 'node:sqlite'
import type { ToolProgress } from '../agent/store.ts'

export function createSqliteToolWriter(db: DatabaseSync) {
  const plan = db.prepare(`
    INSERT INTO tool_calls (step_id, call_id, position, tool_name, input_json, status)
    VALUES (?, ?, ?, ?, ?, 'planned')
  `)

  const start = db.prepare(`
    UPDATE tool_calls SET status = 'started'
    WHERE step_id = ? AND call_id = ? AND status = 'planned'
      AND EXISTS (
        SELECT 1 FROM steps WHERE id = tool_calls.step_id AND finish_reason = 'tool-calls'
      )
  `)

  const complete = db.prepare(`
    UPDATE tool_calls SET status = :outcome, output_json = :output
    WHERE step_id = :stepId AND call_id = :callId
      AND (status = 'started' OR (status = 'planned' AND :outcome = 'skipped'))
  `)

  function planCalls(stepId: number | bigint, calls: ToolCallPart[]) {
    for (const [position, call] of calls.entries()) {
      plan.run(stepId, call.toolCallId, position, call.toolName, JSON.stringify(call.input))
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
