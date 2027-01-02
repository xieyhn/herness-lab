import type { TurnEnd } from './step-completion.ts'
import type { ReconciliationResult, ResumedTurnRecorder, StoredToolCall } from './store.ts'
import type { GetTool, ToolOutput } from './tool-catalog.ts'
import { processToolOutput } from './tool-output.ts'
import { hasPendingToolWork, needsReconciliation, recheckTool } from './tool-plan.ts'

export type ToolCallReconciliationOutcome
  = { status: 'resolved', output: ToolOutput }
    | { status: 'unresolved', reason: string }

function unresolved(value = '无法确认原操作的结果。该操作可能已生效。'): ReconciliationResult {
  return {
    status: 'unresolved',
    output: { type: 'error-text', value },
  }
}

async function reconcileCall(
  call: StoredToolCall,
  getTool: GetTool,
  signal: AbortSignal,
): Promise<ReconciliationResult | { status: 'approval-required' }> {
  const denied = '当前权限不允许核对。原操作可能已生效，结果未知。'
  const tool = getTool(call.toolName)
  if (!tool?.hasSideEffects)
    return unresolved(denied)
  if (!tool.reconcile)
    return unresolved()

  const access = await recheckTool(call, tool)
  signal.throwIfAborted()

  if (access === 'ask')
    return { status: 'approval-required' }
  if (access === 'rejected')
    return unresolved('用户拒绝核对。原操作可能已生效，结果未知。')
  if (access === 'deny')
    return unresolved(denied)

  // 外部异常交给本次恢复的调用方。只有正常返回的未知结果才能结束这次调用。
  const result = await tool.reconcile(
    structuredClone(call.input),
    structuredClone(call.recoveryData),
  )
  signal.throwIfAborted()
  if (result.status === 'unresolved')
    return unresolved()

  return {
    status: 'reconciled',
    ...processToolOutput(result.output, tool.maxToolOutputChars),
  }
}

type ReconciliationOutcome
  = { status: 'finished', end: TurnEnd, calls: StoredToolCall[] }
    | { status: 'approval-required', ids: string[] }
    | { status: 'continue', calls: StoredToolCall[] }

export async function reconcileCalls(
  calls: StoredToolCall[],
  getTool: GetTool,
  recorder: ResumedTurnRecorder,
  signal: AbortSignal,
  endAfterTools: TurnEnd | null,
): Promise<ReconciliationOutcome> {
  const approvalRequired: string[] = []
  const updated = [...calls]
  let remaining = calls.filter(hasPendingToolWork).length

  for (const [index, call] of calls.entries()) {
    if (!needsReconciliation(call))
      continue

    signal.throwIfAborted()
    const result = await reconcileCall(call, getTool, signal)
    if (result.status === 'approval-required') {
      approvalRequired.push(call.toolCallId)
      continue
    }

    remaining--
    const end = await recorder.saveReconciliation(
      call.toolCallId,
      result,
      remaining === 0
        ? endAfterTools
        : null,
    )
    updated[index] = { ...call, status: result.status, modelVisibleOutput: result.output }
    if (end)
      return { status: 'finished', end, calls: updated }
  }

  if (approvalRequired.length)
    return { status: 'approval-required', ids: approvalRequired }

  return { status: 'continue', calls: updated }
}
