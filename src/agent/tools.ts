import type { StaticToolCall, ToolCallPart, ToolResultPart, ToolSet } from 'ai'
import type { ResponseMessage } from './messages.ts'
import type { StepActions, StepRecord } from './step.ts'
import type { RecordProgress } from './store.ts'

// SDK 可能已经为无效参数生成结果，供应商执行的调用也不交给本地工具。
export function pendingLocalCalls(messages: ResponseMessage[]) {
  const calls: ToolCallPart[] = []
  const answered = new Set<string>()

  for (const message of messages) {
    if (typeof message.content === 'string')
      continue

    for (const part of message.content) {
      if (part.type === 'tool-call' && !part.providerExecuted)
        calls.push(part)
      if (part.type === 'tool-result')
        answered.add(part.toolCallId)
    }
  }

  return calls.filter(call => !answered.has(call.toolCallId))
}

interface LocalToolBatch<Tools extends ToolSet> {
  planned: ToolCallPart[]
  calls: StaticToolCall<Tools>[]
  finishReason: StepRecord['finishReason']
  executeTool: StepActions<Tools>['executeTool']
  signal: AbortSignal
  record: RecordProgress
}

export async function runLocalTools<Tools extends ToolSet>(batch: LocalToolBatch<Tools>) {
  const { planned, calls, finishReason, executeTool, signal, record } = batch
  const available = new Map(calls.map(call => [call.toolCallId, call]))
  const results: ToolResultPart[] = []

  for (const { toolCallId, toolName } of planned) {
    const call = available.get(toolCallId)
    let output: ToolResultPart['output']
    let outcome: 'returned' | 'skipped' = 'skipped'

    if (finishReason !== 'tool-calls') {
      output = { type: 'error-text', value: `模型以 ${finishReason} 结束，本次调用未执行` }
    }
    else if (!call || call.providerExecuted || call.toolName !== toolName) {
      output = { type: 'error-text', value: '没有匹配的本地工具调用，本次调用未执行' }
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
