import { randomUUID } from 'node:crypto'
import { frozenSnapshot } from '../shared/snapshot.ts'

export interface UserMessage {
  readonly id: string
  readonly role: 'user'
  readonly source: {
    readonly kind: 'user'
  }
  readonly content: readonly {
    readonly type: 'text'
    readonly text: string
  }[]
}

export function createUserMessage(text: string): UserMessage {
  return frozenSnapshot<UserMessage>({
    id: randomUUID(),
    role: 'user',
    source: { kind: 'user' },
    content: [
      { type: 'text', text },
    ],
  })
}
