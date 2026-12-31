import type { FinishReason, ToolCallPart } from 'ai'
import type { RecordedToolCall } from './approvals.ts'
import type { GetTool, ToolContext, ToolOutput } from './tool-catalog.ts'

type Decision
  = { action: 'allow' }
    | { action: 'deny' | 'ask', reason: string }

export type PolicyResult = Decision['action'] | Decision

export type ToolPolicies<Inputs, Resource> = {
  [K in keyof Inputs]?: PolicyResult | (
    (input: Inputs[K], context: ToolContext<Resource>) => PolicyResult | Promise<PolicyResult>
  )
}

export interface ToolCallPlan {
  call: ToolCallPart
  decision: Decision
}

export function deniedOutput(): ToolOutput {
  return { type: 'error-text', value: '当前请求不允许执行该操作' }
}

export function normalizeDecision(result: PolicyResult): Decision {
  if (typeof result !== 'string')
    return { ...result }

  if (result === 'allow')
    return { action: 'allow' }

  return {
    action: result,
    reason: result === 'ask'
      ? '需要人工审批'
      : '权限策略拒绝',
  }
}

async function decide(call: ToolCallPart, getTool: GetTool): Promise<Decision> {
  const tool = getTool(call.toolName)
  if (!tool)
    return { action: 'deny', reason: '未提供该工具' }

  try {
    return normalizeDecision(await tool.decide(call.input))
  }
  catch {
    return { action: 'deny', reason: '权限检查失败' }
  }
}

export async function planToolCalls(
  toolCallsToPlan: (ToolCallPart & { dynamic?: boolean | undefined })[],
  finishReason: FinishReason,
  getTool: GetTool,
  signal: AbortSignal,
): Promise<ToolCallPlan[]> {
  const toolCallPlans: ToolCallPlan[] = []

  for (const call of toolCallsToPlan) {
    if (signal.aborted)
      break

    let decision: Decision
    if (finishReason !== 'tool-calls')
      decision = { action: 'deny', reason: '模型未要求执行工具' }
    else if (call.dynamic)
      decision = { action: 'deny', reason: '不支持动态调用' }
    else
      decision = await decide(call, getTool)

    toolCallPlans.push({ call, decision })
  }

  if (signal.aborted) {
    return toolCallsToPlan.map((call): ToolCallPlan => ({
      call,
      decision: {
        action: 'deny',
        reason: '用户已停止',
      },
    }))
  }

  return toolCallPlans
}

export async function recheckToolCalls(
  recordedToolCalls: RecordedToolCall[],
  getTool: GetTool,
  signal: AbortSignal,
): Promise<{ toolCallPlans: ToolCallPlan[], toolCallIdsToSkip: string[] }> {
  const toolCallPlans: ToolCallPlan[] = []
  const toolCallIdsToSkip: string[] = []
  for (const saved of recordedToolCalls) {
    signal.throwIfAborted()
    const { toolCallId, toolName, input, permission, approvalRequest } = saved
    const call: ToolCallPart = {
      type: 'tool-call',
      toolCallId,
      toolName,
      input,
    }
    const approved = permission === 'ask' && approvalRequest?.decision === 'approved'
    let allowed = false

    // 已拒绝的调用不可放行。原先直接允许的调用没有审批，不能满足新增的审批要求。
    if (permission === 'allow' || approved) {
      const current = await decide(call, getTool)
      allowed = current.action === 'allow' || (current.action === 'ask' && approved)
    }

    if (!allowed && permission !== 'deny')
      toolCallIdsToSkip.push(toolCallId)

    toolCallPlans.push({
      call,
      decision: allowed
        ? { action: 'allow' }
        : { action: 'deny', reason: '未获执行许可' },
    })
  }
  return { toolCallPlans, toolCallIdsToSkip }
}
