import type { AssistantModelMessage, ModelMessage, ToolCallPart, ToolModelMessage, ToolResultPart } from 'ai'
import type { Step } from './agent-loop.ts'
import type { ModelCall } from './model-request.ts'

export type ResponseMessage = AssistantModelMessage | ToolModelMessage

interface ToolExchange {
  calls: ToolCallPart[]
  answered: Set<string>
}

// SDK 也会为参数错误生成结果。实时执行和中断修复须识别相同的一组本地调用。
export function readToolExchange(messages: ResponseMessage[]): ToolExchange | null {
  const calls = new Map<string, ToolCallPart>()
  const answered = new Set<string>()
  for (const message of messages) {
    if (typeof message.content === 'string')
      continue

    for (const part of message.content) {
      if (part.type === 'tool-call') {
        if (calls.has(part.toolCallId))
          return null
        calls.set(part.toolCallId, part)
      }
      else if (part.type === 'tool-result') {
        const call = calls.get(part.toolCallId)
        if (!call || call.toolName !== part.toolName || answered.has(part.toolCallId))
          return null
        answered.add(part.toolCallId)
      }
    }
  }

  return {
    calls: Array.from(calls.values()),
    answered,
  }
}

// 中断时仅保留已经输出的文本，不回放未完成的工具调用。
export function buildModelMessages(model: ModelCall): ResponseMessage[] {
  if (model.status === 'responded')
    return model.messages

  return model.text
    ? [
        { role: 'assistant', content: model.text },
      ]
    : []
}

export function appendToolResults(messages: ResponseMessage[], localToolResults: ToolResultPart[]): ResponseMessage[] {
  if (!localToolResults.length)
    return messages

  const sdkMessage = messages.at(-1)
  if (sdkMessage?.role !== 'tool') {
    return [
      ...messages,
      { role: 'tool', content: localToolResults },
    ]
  }

  // 单步响应末尾的工具消息可能只包含 SDK 生成的参数错误。合并时只调整结果顺序，
  // 保留其他消息片段、SDK 元数据和单独存档的原始响应。
  const content = [
    ...sdkMessage.content,
    ...localToolResults,
  ]
  const combined = [
    ...messages.slice(0, -1),
    { ...sdkMessage, content },
  ]
  const exchange = readToolExchange(combined)
  if (!exchange || exchange.answered.size !== exchange.calls.length)
    throw new Error('工具结果与原调用不匹配')

  const results = content.filter(part => part.type === 'tool-result')
  const resultsByCallId = new Map(results.map(result => [result.toolCallId, result]))
  let position = 0
  for (const call of exchange.calls) {
    const result = resultsByCallId.get(call.toolCallId)
    if (!result)
      continue

    while (content[position]?.type === 'tool-approval-response')
      position++
    content[position] = result
    position++
  }

  return combined
}

export function buildStepMessages(step: Step): ModelMessage[] {
  const responses = appendToolResults(buildModelMessages(step.model), step.localToolResults)

  return [
    ...step.supplements,
    ...responses,
  ]
}

export function assistantText(messages: ResponseMessage[]): string {
  return messages.map((message) => {
    if (message.role !== 'assistant')
      return ''

    if (typeof message.content === 'string')
      return message.content

    return message.content
      .filter(part => part.type === 'text')
      .map(part => part.text)
      .join('')
  }).join('')
}
