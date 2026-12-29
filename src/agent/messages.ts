import type { AssistantModelMessage, ToolModelMessage } from 'ai'

export type ResponseMessage = AssistantModelMessage | ToolModelMessage

export function buildStepMessages(
  modelMessages: ResponseMessage[],
  localResults: ToolModelMessage['content'],
): ResponseMessage[] {
  if (!localResults.length)
    return modelMessages

  return [
    ...modelMessages,
    { role: 'tool', content: localResults },
  ]
}

export function assistantText(messages: ResponseMessage[]) {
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
