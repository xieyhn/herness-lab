import type { ToolResultPart, ToolSet, TypedToolCall } from 'ai'
import type { StepActions } from './agent-loop.ts'
import type { ModelRequestResult } from './model-request.ts'
import type { RecordProgress } from './store.ts'

interface LocalToolBatch<Tools extends ToolSet> {
  calls: TypedToolCall<Tools>[]
  finishReason: ModelRequestResult['finishReason']
  executeTool: StepActions<Tools>['executeTool']
  signal: AbortSignal
  record: RecordProgress
}

export async function runLocalTools<Tools extends ToolSet>(batch: LocalToolBatch<Tools>) {
  const { calls, finishReason, executeTool, signal, record } = batch
  const results: ToolResultPart[] = []

  for (const call of calls) {
    const { toolCallId, toolName } = call
    let output: ToolResultPart['output']
    let outcome: 'returned' | 'skipped' = 'skipped'

    if (finishReason !== 'tool-calls') {
      output = { type: 'error-text', value: `模型以 ${finishReason} 结束，本次调用未执行` }
    }
    else if (call.dynamic) {
      output = { type: 'error-text', value: '当前不支持动态工具调用，本次调用未执行' }
    }
    else {
      if (!signal.aborted)
        await record({ type: 'tool-start', toolCallId })

      if (signal.aborted) {
        output = { type: 'error-text', value: '用户已停止，本次调用未执行' }
      }
      else {
        output = await executeTool(call)
        outcome = 'returned'
      }
    }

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
