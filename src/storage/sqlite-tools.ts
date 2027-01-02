import type { DatabaseSync } from 'node:sqlite'
import type { ToolProgress } from '../agent/store.ts'
import type { ToolCallPlan } from '../agent/tool-plan.ts'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { deniedOutput } from '../agent/tool-plan.ts'
import { saveFullToolOutput } from './sqlite-outputs.ts'
import { writeTransaction } from './sqlite-transaction.ts'

function encodeExact(value: unknown): string {
  const json = JSON.stringify(value)
  if (json === undefined || !isDeepStrictEqual(JSON.parse(json), value))
    throw new Error('工具参数和核对依据必须能无损保存为 JSON')

  return json
}

export function createSqliteToolWriter(db: DatabaseSync, resumedPauseId?: string) {
  const plan = db.prepare(`
    INSERT INTO tool_calls (
      step_id,
      call_id,
      position,
      tool_name,
      input_json,
      has_side_effects,
      recovery_data_json,
      preview,
      permission,
      permission_reason,
      status,
      model_visible_output_json
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)

  const request = db.prepare(`
    INSERT INTO tool_approvals (
      id,
      pause_id,
      step_id,
      call_id
    )
    VALUES (?, ?, ?, ?)
  `)

  const running = `
    EXISTS (
      SELECT 1
      FROM steps s
      JOIN running_turns t ON t.id = s.turn_id
      WHERE s.id = tool_calls.step_id AND s.finish_reason = 'tool-calls'
        AND t.resumed_pause_id IS :resumedPauseId
    )
  `

  // 执行权跟随最近一次接手。审批只认本调用最后一次申请，两者可来自不同暂停。
  const start = db.prepare(`
    UPDATE tool_calls
    SET status = 'started', model_visible_output_json = NULL
    WHERE step_id = :stepId AND call_id = :callId
      AND ${running}
      AND (
        (:reason = 'initial' AND status = 'planned')
        OR (
          has_side_effects = 0
          AND :resumedPauseId IS NOT NULL
          AND :reason = 'retry' AND status = 'started'
        )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM tool_attempts
        WHERE step_id = :stepId
          AND call_id = :callId
          AND resumed_pause_id IS :resumedPauseId
      )
      AND (
        (
          permission = 'allow'
          AND NOT EXISTS (
            SELECT 1
            FROM current_tool_approvals
            WHERE step_id = :stepId AND call_id = :callId
          )
        )
        OR (
          permission <> 'deny'
          AND EXISTS (
            SELECT 1
            FROM current_tool_approvals a
            JOIN turn_pauses p ON p.id = a.pause_id
            WHERE a.step_id = :stepId
              AND a.call_id = :callId
              AND a.decision = 'approved'
              AND a.purpose = 'execute'
              AND p.status = 'resumed'
              AND p.reason = 'tool-approval'
          )
        )
      )
  `)

  const beginAttempt = db.prepare(`
    INSERT INTO tool_attempts (
      step_id,
      call_id,
      attempt_no,
      reason,
      resumed_pause_id,
      approval_id,
      status
    )
    SELECT
      :stepId,
      :callId,
      coalesce(max(attempt_no), 0) + 1,
      :reason,
      :resumedPauseId,
      (SELECT id FROM current_tool_approvals WHERE step_id = :stepId AND call_id = :callId),
      'started'
    FROM tool_attempts
    WHERE step_id = :stepId AND call_id = :callId
  `)

  const finishAttempt = db.prepare(`
    UPDATE tool_attempts
    SET status = :outcome,
        output_json = :output,
        finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE step_id = :stepId
      AND call_id = :callId
      AND status = 'started'
      AND resumed_pause_id IS :resumedPauseId
  `)

  const complete = db.prepare(`
    UPDATE tool_calls
    SET status = :outcome, model_visible_output_json = :output
    WHERE step_id = :stepId
      AND call_id = :callId
      AND (
        status = 'started'
        OR (
          :outcome = 'skipped'
          AND status = 'planned'
        )
      )
      AND ${running}
  `)

  function planCalls(
    stepId: number | bigint,
    toolCallPlans: ToolCallPlan[],
    pauseId?: string,
  ): void {
    for (const [position, item] of toolCallPlans.entries()) {
      const {
        call,
        decision,
        hasSideEffects,
        recoveryData,
        preview,
        skipOutput,
      } = item
      const denied = decision.action === 'deny'
      plan.run(
        stepId,
        call.toolCallId,
        position,
        call.toolName,
        denied
          ? JSON.stringify(call.input)
          : encodeExact(call.input),
        Number(hasSideEffects),
        recoveryData === undefined
          ? null
          : encodeExact(recoveryData),
        preview ?? null,
        decision.action,
        decision.action === 'allow'
          ? null
          : decision.reason,
        denied ? 'skipped' : 'planned',
        denied
          ? JSON.stringify(skipOutput ?? deniedOutput())
          : null,
      )
      saveFullToolOutput(db, stepId, call.toolCallId, item.fullOutput)

      if (decision.action === 'ask') {
        if (!pauseId)
          throw new Error('工具审批缺少暂停记录')

        request.run(
          randomUUID(),
          pauseId,
          stepId,
          call.toolCallId,
        )
      }
    }
  }

  function recordTool(stepId: number | bigint, event: ToolProgress): void {
    const target = {
      stepId,
      callId: event.toolCallId,
      resumedPauseId: resumedPauseId ?? null,
    }

    function save(): void {
      if (event.type === 'tool-start') {
        const attempt = { ...target, reason: event.reason }
        if (start.run(attempt).changes !== 1)
          throw new Error('工具调用不存在或当前状态不允许此操作')

        beginAttempt.run(attempt)

        return
      }

      const end = {
        ...target,
        outcome: event.outcome,
        output: JSON.stringify(event.output),
      }
      if (complete.run(end).changes !== 1)
        throw new Error('工具调用不存在或当前状态不允许此操作')

      const saved = finishAttempt.run(end)
      if (event.outcome === 'returned' && saved.changes !== 1)
        throw new Error('工具结果没有对应的执行尝试')

      saveFullToolOutput(db, stepId, event.toolCallId, event.fullOutput)
    }

    // 接手事务中也会记录被拒绝的调用。
    if (db.isTransaction)
      save()
    else
      writeTransaction(db, save)
  }

  return { planCalls, recordTool }
}
