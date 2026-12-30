import type { ToolResultPart, ToolSet, TypedToolCall } from 'ai'
import type { ModelRequestResult } from './model-request.ts'
import type { RecordProgress, ToolProgress } from './store.ts'
import type { GetTool } from './tool-catalog.ts'

interface LocalToolBatch<Tools extends ToolSet> {
  calls: TypedToolCall<Tools>[]
  finishReason: ModelRequestResult['finishReason']
  getTool: GetTool<Tools>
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

async function runCall<Tools extends ToolSet>(
  call: TypedToolCall<Tools>,
  { finishReason, getTool, signal, record }: LocalToolBatch<Tools>,
): Promise<ToolCompletion> {
  if (finishReason !== 'tool-calls')
    return skipped(`模型以 ${finishReason} 结束，本次调用未执行`)

  if (call.dynamic)
    return skipped('当前不支持动态工具调用')

  const tool = getTool(call.toolName)
  if (!tool)
    return skipped('本轮未提供该工具')

  if (signal.aborted)
    return skipped('用户已停止')

  await record({
    type: 'tool-start',
    toolCallId: call.toolCallId,
  })

  if (signal.aborted)
    return skipped('用户已停止')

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
