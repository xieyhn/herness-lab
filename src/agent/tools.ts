import type { ToolCallPart, ToolResultPart, ToolSet, TypedToolCall } from 'ai'
import type { ModelRequestResult } from './model-request.ts'
import type { RecordProgress, ToolProgress } from './store.ts'
import type { GetTool } from './tool-catalog.ts'

type ToolInvocation = Pick<ToolCallPart, 'toolName' | 'input'>

export type AuthorizeTool = (call: ToolInvocation) => boolean

export interface ToolDispatch<Tools extends ToolSet> {
  getTool: GetTool<Tools>
  authorizeTool: AuthorizeTool
}

interface LocalToolBatch<Tools extends ToolSet> extends ToolDispatch<Tools> {
  calls: TypedToolCall<Tools>[]
  finishReason: ModelRequestResult['finishReason']
  signal: AbortSignal
  record: RecordProgress
}

type ToolCompletion = Pick<
  Extract<ToolProgress, { type: 'tool-end' }>,
  'outcome' | 'output'
>

function skipped(value: string): ToolCompletion {
  return {
    outcome: 'skipped',
    output: {
      type: 'error-text',
      value,
    },
  }
}

function isAuthorized({ toolName, input }: ToolInvocation, authorizeTool: AuthorizeTool) {
  try {
    // 授权回调修改参数时，后续复核和执行仍使用已记录的值。
    return authorizeTool({
      toolName,
      input: structuredClone(input),
    }) === true
  }
  catch {
    process.emitWarning('工具授权检查失败，本次调用已拒绝')
    return false
  }
}

function checkAccess(call: ToolInvocation, signal: AbortSignal, authorizeTool: AuthorizeTool) {
  // 宿主的授权回调也可能同步取消本轮。
  const allowed = !signal.aborted && isAuthorized(call, authorizeTool)
  if (signal.aborted)
    return skipped('用户已停止')

  if (!allowed)
    return skipped('工具调用未获授权')
}

async function runCall<Tools extends ToolSet>(
  call: TypedToolCall<Tools>,
  {
    finishReason,
    getTool,
    authorizeTool,
    signal,
    record,
  }: LocalToolBatch<Tools>,
): Promise<ToolCompletion> {
  if (finishReason !== 'tool-calls')
    return skipped(`模型以 ${finishReason} 结束，本次调用未执行`)

  if (call.dynamic)
    return skipped('当前不支持动态工具调用')

  const tool = getTool(call.toolName)
  if (!tool)
    return skipped('工具未注册')

  const beforeStart = checkAccess(call, signal, authorizeTool)
  if (beforeStart)
    return beforeStart

  await record({
    type: 'tool-start',
    toolCallId: call.toolCallId,
  })

  const beforeExecute = checkAccess(call, signal, authorizeTool)
  if (beforeExecute)
    return beforeExecute

  const output = await tool.execute(call.input)

  return { outcome: 'returned', output }
}

export async function runLocalTools<Tools extends ToolSet>(batch: LocalToolBatch<Tools>) {
  const { calls, record } = batch
  const results: ToolResultPart[] = []

  for (const call of calls) {
    const { toolCallId, toolName } = call
    const { outcome, output } = await runCall(call, batch)

    await record({
      type: 'tool-end',
      toolCallId,
      outcome,
      output,
    })

    results.push({
      type: 'tool-result',
      toolCallId,
      toolName,
      output,
    })
  }

  return results
}
