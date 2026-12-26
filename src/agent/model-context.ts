import type { ModelContext } from '../llm/types.ts'
import type { ModelMessage } from '../message/types.ts'
import type { SessionEvent } from '../session/events.ts'

export function buildModelContext(
  events: readonly SessionEvent[],
): ModelContext {
  let systemPrompt = ''
  const messages: ModelMessage[] = []

  for (const event of events) {
    switch (event.type) {
      case 'system/message':
        systemPrompt = event.data.content
        break
      case 'user/message':
        messages.push({ role: 'user', content: event.data.content })
        break
      case 'assistant/message': {
        const text = event.data.content

        if (text.trim()) {
          messages.push({
            role: 'assistant',
            content: [
              { type: 'text', text },
            ],
          })
        }

        break
      }
    }
  }

  return { systemPrompt, messages }
}
