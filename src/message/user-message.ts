import type { TextBlock } from './types.ts'
import { randomUUID } from 'node:crypto'
import { frozenSnapshot } from '../shared/snapshot.ts'

export interface UserMessage {
  readonly id: string
  readonly role: 'user'
  readonly source: {
    readonly kind: 'user' | 'model-selection'
  }
  readonly content: readonly TextBlock[]
}

export function createUserMessage(
  text: string,
  kind: UserMessage['source']['kind'] = 'user',
): UserMessage {
  return frozenSnapshot<UserMessage>({
    id: randomUUID(),
    role: 'user',
    source: { kind },
    content: [
      { type: 'text', text },
    ],
  })
}
