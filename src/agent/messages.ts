import type { AssistantModelMessage, ToolModelMessage, ToolResultPart } from 'ai'
import type { Step } from './agent-loop.ts'
import type { ModelCall } from './model-request.ts'

export type ResponseMessage = AssistantModelMessage | ToolModelMessage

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

  return [
    ...messages,
    { role: 'tool', content: localToolResults },
  ]
}

export function buildStepMessages(step: Step): ResponseMessage[] {
  return appendToolResults(buildModelMessages(step.model), step.localToolResults)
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
