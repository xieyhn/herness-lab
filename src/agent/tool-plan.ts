import type { FinishReason, ToolCallPart, ToolResultPart } from 'ai'
import type { AttemptReason, SkippedCall, StoredToolCall } from './store.ts'
import type { GetTool, RecoveryData, ToolContext, ToolOutput } from './tool-catalog.ts'
import type { FullToolOutput } from './tool-output.ts'

import { TurnConflictError } from './store.ts'
import { processToolOutput } from './tool-output.ts'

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
  hasSideEffects: boolean
  recoveryData?: RecoveryData
  preview?: string
  skipOutput?: ToolOutput
  fullOutput?: FullToolOutput
}

export type ToolAction
  = { action: 'execute', call: ToolCallPart, reason: AttemptReason, recoveryData?: RecoveryData }
    | { action: 'reuse', result: ToolResultPart }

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

async function decide(tool: ReturnType<GetTool>, input: unknown): Promise<Decision> {
  if (!tool)
    return { action: 'deny', reason: '未提供该工具' }

  try {
    return normalizeDecision(await tool.decide(input))
  }
  catch {
    return { action: 'deny', reason: '权限检查失败' }
  }
}

async function prepareCall(
  call: ToolCallPart,
  tool: ReturnType<GetTool>,
  decision: Decision,
): Promise<ToolCallPlan> {
  const plan: ToolCallPlan = {
    call,
    decision,
    hasSideEffects: tool?.hasSideEffects ?? false,
  }
  if (decision.action === 'deny' || !tool)
    return plan

  if (tool.kind === 'output-query') {
    const rejection = await tool.checkRequest(call.input)
    if (rejection) {
      plan.decision = { action: 'deny', reason: '结果查询请求无效' }
      plan.skipOutput = rejection
    }
    return plan
  }
  if (!tool.hasSideEffects || !tool.prepare)
    return plan

  try {
    const prepared = structuredClone(await tool.prepare(call.input))
    if (prepared.status === 'rejected') {
      const result = processToolOutput(prepared.output, tool.maxToolOutputChars)
      plan.decision = { action: 'deny', reason: '执行前置条件不满足' }
      plan.skipOutput = result.output
      if (result.fullOutput)
        plan.fullOutput = result.fullOutput
    }
    else {
      plan.recoveryData = prepared.recoveryData
      if (prepared.preview !== undefined)
        plan.preview = prepared.preview
    }
  }
  catch {
    plan.decision = { action: 'deny', reason: '工具准备失败' }
  }

  return plan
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

    const tool = getTool(call.toolName)
    let decision: Decision
    if (finishReason !== 'tool-calls')
      decision = { action: 'deny', reason: '模型未要求执行工具' }
    else if (call.dynamic)
      decision = { action: 'deny', reason: '不支持动态调用' }
    else
      decision = await decide(tool, call.input)

    if (!signal.aborted)
      toolCallPlans.push(await prepareCall(call, tool, decision))
  }

  if (signal.aborted) {
    return toolCallsToPlan.map((call): ToolCallPlan => ({
      call,
      hasSideEffects: getTool(call.toolName)?.hasSideEffects ?? false,
      decision: { action: 'deny', reason: '用户已停止' },
    }))
  }

  return toolCallPlans
}

function reuse({ toolCallId, toolName }: Pick<ToolCallPart, 'toolName' | 'toolCallId'>, output: ToolOutput): ToolAction {
  return {
    action: 'reuse',
    result: {
      type: 'tool-result',
      toolCallId,
      toolName,
      output,
    },
  }
}

export function planExecution(plan: ToolCallPlan): ToolAction {
  const { call, decision, recoveryData, skipOutput } = plan

  if (decision.action === 'deny')
    return reuse(call, skipOutput ?? deniedOutput())
  if (decision.action !== 'allow')
    throw new Error('调用尚未获准执行')

  return {
    action: 'execute',
    reason: 'initial',
    call,
    ...(recoveryData !== undefined && { recoveryData }),
  }
}

type ToolAccess = 'allow' | 'deny' | 'ask' | 'rejected'

export function hasPendingToolWork(call: StoredToolCall): boolean {
  return call.status === 'planned' || call.status === 'started'
}

export function needsReconciliation(call: StoredToolCall): boolean {
  return call.status === 'started' && call.hasSideEffects
}

// 审批只授权指定用途。执行许可不允许直接读取外部回执。
export async function recheckTool(saved: StoredToolCall, tool: ReturnType<GetTool>): Promise<ToolAccess> {
  const purpose = needsReconciliation(saved)
    ? 'reconcile'
    : 'execute'
  const approval = saved.approvalRequest?.purpose === purpose
    ? saved.approvalRequest
    : null
  if (approval?.decision === 'rejected')
    return 'rejected'
  if (approval && !approval.decision)
    throw new TurnConflictError('还有未答复的审批请求')

  if (!tool || tool.hasSideEffects !== saved.hasSideEffects || saved.permission === 'deny')
    return 'deny'

  const current = await tool.decide(saved.input)
  const decision = normalizeDecision(current)
  if (decision.action === 'deny')
    return 'deny'
  if (decision.action === 'ask' && !approval)
    return 'ask'

  return 'allow'
}

interface ResumeActions {
  actions: ToolAction[]
  skipped: SkippedCall[]
  approvalRequired: string[]
}

export async function recheckToolCalls(
  calls: StoredToolCall[],
  getTool: GetTool,
  signal: AbortSignal,
): Promise<ResumeActions> {
  const actions: ToolAction[] = []
  const skipped: SkippedCall[] = []
  const approvalRequired: string[] = []

  for (const saved of calls) {
    signal.throwIfAborted()
    const { toolCallId, toolName, input, recoveryData, status } = saved

    if (!hasPendingToolWork(saved)) {
      if (!saved.modelVisibleOutput)
        throw new TurnConflictError('已结束的调用缺少模型可见结果')
      actions.push(reuse(saved, saved.modelVisibleOutput))
      continue
    }
    if (needsReconciliation(saved))
      throw new TurnConflictError('工具结果尚未确认，禁止重复执行')

    const tool = getTool(toolName)
    const access = await recheckTool(saved, tool)
    // 恢复时重新检查结果来源、可见范围和当前输出预算。
    if (tool?.kind === 'output-query' && access === 'allow') {
      const rejection = await tool.checkRequest(input)
      if (rejection) {
        skipped.push({ toolCallId, output: rejection })
        actions.push(reuse(saved, rejection))
        continue
      }
    }
    if (access === 'ask') {
      approvalRequired.push(toolCallId)
      continue
    }
    if (access !== 'allow') {
      const output: ToolOutput = access === 'rejected'
        ? { type: 'error-text', value: '用户拒绝了本次操作，操作未执行。' }
        : deniedOutput()
      skipped.push({ toolCallId, output })
      actions.push(reuse(saved, output))
      continue
    }

    actions.push({
      action: 'execute',
      reason: status === 'planned'
        ? 'initial'
        : 'retry',
      call: {
        type: 'tool-call',
        toolCallId,
        toolName,
        input,
      },
      ...(recoveryData !== undefined && { recoveryData }),
    })
  }

  return { actions, skipped, approvalRequired }
}
