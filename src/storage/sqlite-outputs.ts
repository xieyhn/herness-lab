import type { DatabaseSync } from 'node:sqlite'
import type { FullToolOutput, ToolOutputReader } from '../agent/tool-output.ts'
import z from 'zod'
import { outputQueryNames } from '../agent/tool-output.ts'

const storedOutput = z.object({
  content: z.string(),
  totalChars: z.int().nonnegative(),
})

// 与调用的模型可见结果共用事务。短结果已经完整保存在调用记录中。
export function saveFullToolOutput(
  db: DatabaseSync,
  stepId: number | bigint,
  callId: string,
  output: FullToolOutput | undefined,
): void {
  if (!output)
    return

  const saved = db.prepare(`
    INSERT INTO tool_outputs (id, step_id, call_id, format, content, total_chars)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(output.id, stepId, callId, output.format, output.content, output.totalChars)
  if (saved.changes !== 1)
    throw new Error('工具结果原文未能保存')
}

export function createSqliteToolOutputReader(
  db: DatabaseSync,
  sessionId: string,
  profileId: string,
  assertOwner: () => void,
): ToolOutputReader {
  // 调用 ID 仅在同一步内唯一。预检和读取都按原始调用核对来源及分支可见范围。
  const visibleOutput = `
    FROM tool_outputs o
    JOIN tool_calls c ON c.step_id = o.step_id AND c.call_id = o.call_id
    JOIN steps s ON s.id = o.step_id
    JOIN session_turns t ON t.id = s.turn_id
    JOIN sessions h ON h.id = t.visible_session_id
    WHERE o.id = ? AND t.visible_session_id = ? AND h.profile_id = ?
      AND c.tool_name NOT IN (${outputQueryNames.map(() => '?').join(', ')})
  `
  const check = db.prepare(`SELECT 1 ${visibleOutput}`)
  const load = db.prepare(`SELECT o.content, o.total_chars AS totalChars ${visibleOutput}`)

  return {
    async canRead(resultId) {
      assertOwner()
      return check.get(resultId, sessionId, profileId, ...outputQueryNames) !== undefined
    },
    async read(resultId) {
      assertOwner()
      const row = load.get(resultId, sessionId, profileId, ...outputQueryNames)
      return row
        ? storedOutput.parse(row)
        : undefined
    },
  }
}
