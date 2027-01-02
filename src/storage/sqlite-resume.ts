import type { DatabaseSync } from 'node:sqlite'
import type { StepPause } from '../agent/agent-loop.ts'
import type { PauseRef } from '../agent/pauses.ts'
import type { ResumedTurnRecorder, ResumeTurnContext, TurnStarted } from '../agent/store.ts'
import type { ActivePause } from './sqlite-pauses.ts'
import { randomUUID } from 'node:crypto'
import { localToolResultsSchema, TurnConflictError } from '../agent/store.ts'
import { needsReconciliation } from '../agent/tool-plan.ts'
import { hasAllToolResults, readResumeHistory } from './sqlite-history.ts'
import { saveFullToolOutput } from './sqlite-outputs.ts'
import { closePause, recheckPause, requireActivePause } from './sqlite-pauses.ts'
import { createSqliteTurnRecorder } from './sqlite-recorder.ts'
import { beginModelAttempt } from './sqlite-steps.ts'
import { createSqliteToolWriter } from './sqlite-tools.ts'
import { readTransaction, writeTransaction } from './sqlite-transaction.ts'
import { commitTurnEnd } from './sqlite-turn-end.ts'

function createApprovalPause(db: DatabaseSync, current: ActivePause, ids: string[]): StepPause {
  const { pause, stepId } = current
  const pauseId = randomUUID()
  db.prepare(`
    INSERT INTO turn_pauses (id, turn_id, step_id, reason, status)
    VALUES (?, ?, ?, 'tool-approval', 'waiting')
  `).run(pauseId, pause.turnId, stepId)

  const insert = db.prepare(`
    INSERT INTO tool_approvals (id, pause_id, step_id, call_id, purpose)
    SELECT ?, ?, step_id, call_id,
           CASE WHEN status = 'started' AND has_side_effects = 1 THEN 'reconcile' ELSE 'execute' END
    FROM tool_calls
    WHERE step_id = ? AND call_id = ? AND status IN ('planned', 'started')
  `)
  for (const id of ids) {
    if (insert.run(randomUUID(), pauseId, stepId, id).changes !== 1)
      throw new TurnConflictError('审批请求缺少待处理的工具调用')
  }

  return {
    reason: 'tool-approval',
    pauseId,
    turnId: pause.turnId,
    stepNo: pause.stepNo,
  }
}

// 接手后，核对与后续执行共用一次执行权。新暂停或轮次终态会使旧记录器失效。
function createResumedRecorder(
  db: DatabaseSync,
  active: ActivePause,
  history: ReturnType<typeof readResumeHistory>,
  assertOwner: () => void,
  onStart: TurnStarted,
): ResumedTurnRecorder {
  const { pause, stepId } = active
  const { turnId, pauseId, sessionId, profileId } = pause
  const calls = new Map(active.calls.map(call => [call.toolCallId, call]))
  const recorder = createSqliteTurnRecorder(db, {
    sessionId,
    profileId,
    userMessage: history.userMessage,
    snapshot: history.snapshot,
    assertOwner,
    onStart,
    source: {
      type: 'resume',
      turnId,
      stepId,
      pauseId,
      modelOffset: history.resumeStep.type === 'retry-model'
        ? history.resumeStep.supplements.length
        : 0,
    },
  })

  function assertClaim(): void {
    assertOwner()
    const claim = db.prepare(`
      SELECT 1 FROM running_turns t JOIN sessions s ON s.id = t.session_id
      WHERE s.id = ? AND t.id = ? AND t.resumed_pause_id = ? AND s.profile_id = ?
    `).get(sessionId, turnId, pauseId, profileId)
    if (!claim)
      throw new TurnConflictError('轮次已结束或执行权已失效')
  }

  return {
    ...recorder,

    async pauseForApproval(ids) {
      return writeTransaction(db, () => {
        assertClaim()
        return createApprovalPause(db, active, ids)
      })
    },

    async saveReconciliation(toolCallId, result, end) {
      const call = calls.get(toolCallId)
      if (!call || !needsReconciliation(call))
        throw new TurnConflictError('调用无需核对')

      localToolResultsSchema.parse([
        {
          type: 'tool-result',
          toolCallId,
          toolName: call.toolName,
          output: result.output,
        },
      ])
      return writeTransaction(db, () => {
        assertClaim()
        const saved = db.prepare(`
          UPDATE tool_calls
          SET status = ?, model_visible_output_json = ?
          WHERE step_id = ? AND call_id = ? AND status = 'started' AND has_side_effects = 1
        `).run(result.status, JSON.stringify(result.output), stepId, toolCallId)
        if (saved.changes !== 1)
          throw new TurnConflictError('待核对的工具调用不存在或已处理')

        saveFullToolOutput(db, stepId, toolCallId, result.fullOutput)
        if (!end)
          return null

        // 最后一项核对与终态一起提交，失败时原调用仍可核对。
        if (!hasAllToolResults(db, stepId))
          throw new TurnConflictError('工具步骤仍有待处理的调用')
        return commitTurnEnd(db, turnId, end, {
          type: 'execution',
          resumedPauseId: pauseId,
        })
      })
    },
  }
}

export async function loadResumeContext(
  db: DatabaseSync,
  sessionId: string,
  profileId: string,
  ref: PauseRef,
  assertOwner: () => void,
): Promise<ResumeTurnContext> {
  assertOwner()
  const { active, history } = readTransaction(db, () => {
    const active = requireActivePause(db, ref)
    const { pause } = active
    if (pause.profileId !== profileId || sessionId !== ref.sessionId)
      throw new TurnConflictError('会话归属已变化')
    if (pause.status !== 'ready')
      throw new TurnConflictError('还有未答复的审批请求')
    if (active.cancelRequested && !active.calls.some(needsReconciliation))
      throw new TurnConflictError('该轮次已取消，无需继续')

    return {
      active,
      history: readResumeHistory(db, pause),
    }
  })

  function claim(): void {
    assertOwner()
    recheckPause(db, active)
    closePause(db, active.pause, 'resumed')
  }

  return {
    ...history,
    recordedToolCalls: active.calls,
    cancelRequested: active.cancelRequested,

    async replacePauseWithApproval(ids) {
      return writeTransaction(db, () => {
        claim()
        return createApprovalPause(db, active, ids)
      })
    },

    async claimPausedStep(skipped, onStart) {
      writeTransaction(db, () => {
        claim()
        const { pause, stepId } = active
        if (pause.reason === 'model-interruption')
          beginModelAttempt(db, stepId)

        if (skipped.length) {
          const { recordTool } = createSqliteToolWriter(db, pause.pauseId)
          for (const call of skipped)
            recordTool(stepId, { type: 'tool-end', outcome: 'skipped', ...call })
        }
      })
      return createResumedRecorder(db, active, history, assertOwner, onStart)
    },
  }
}
