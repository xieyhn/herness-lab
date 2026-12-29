import type { DatabaseSync } from 'node:sqlite'
import type { ToolProgress } from '../agent/store.ts'

export function createSqliteToolWriter(db: DatabaseSync) {
  const insert = db.prepare(`
    INSERT INTO tool_calls (
      step_id,
      call_id,
      position,
      tool_name,
      input_json,
      outcome,
      output_json
    )
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)

  const complete = db.prepare(`
    UPDATE tool_calls
    SET outcome = ?, output_json = ?
    WHERE step_id = ?
      AND call_id = ?
      AND outcome IS NULL
  `)

  return function writeTool(stepId: number | bigint, event: ToolProgress) {
    if (event.type === 'tool-end') {
      const result = complete.run(
        event.outcome,
        JSON.stringify(event.output),
        stepId,
        event.toolCallId,
      )

      if (result.changes !== 1)
        throw new Error(`工具调用不存在或已有结果`)

      return
    }

    const skipped = event.type === 'tool-skipped'

    insert.run(
      stepId,
      event.toolCallId,
      event.position,
      event.toolName,
      JSON.stringify(event.input),
      skipped ? 'skipped' : null,
      skipped
        ? JSON.stringify(event.output)
        : null,
    )
  }
}
