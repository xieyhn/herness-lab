import type { InboxInsertion, InboxTarget, SessionEvent } from './session-data.ts'
import type { Session } from './session.ts'
import type { UserMessage } from './user-message.ts'
import { frozenSnapshot } from './snapshot.ts'

export type InboxQueues = Readonly<Record<InboxTarget, readonly UserMessage[]>>

export const initialInbox = frozenSnapshot<InboxQueues>({
  'next-turn': [],
  'next-step': [],
})

function validateInsertion(
  queues: InboxQueues,
  change: InboxInsertion,
) {
  const { target, start, inserted } = change

  if (
    !Number.isSafeInteger(start)
    || start < 0
    || start > queues[target].length
  ) {
    throw new Error(`无效的入队位置 ${start}`)
  }

  const pending = [
    ...queues['next-turn'],
    ...queues['next-step'],
  ]

  const ids = new Set(pending.map(message => message.id))

  for (const message of inserted) {
    if (ids.has(message.id))
      throw new Error(`消息 ${message.id} 已在队列中`)

    ids.add(message.id)
  }
}

export function advanceInbox(
  queues: InboxQueues,
  event: SessionEvent,
): InboxQueues {
  if (event.type !== 'agent/inbox/spliced')
    return queues

  validateInsertion(queues, event.data)

  const { target, start, inserted } = event.data

  const updated = queues[target].toSpliced(start, 0, ...inserted)

  return Object.freeze({
    ...queues,
    [target]: Object.freeze(updated),
  })
}

export class AgentInbox {
  constructor(
    private readonly session: Session,
    private readonly readQueues: () => InboxQueues,
    private readonly notifyInserted: (message: UserMessage) => void,
  ) {}

  get nextTurn() {
    return this.readQueues()['next-turn']
  }

  get nextStep() {
    return this.readQueues()['next-step']
  }

  append(target: InboxTarget, message: UserMessage) {
    const queues = this.readQueues()

    const change = {
      target,
      start: queues[target].length,
      inserted: [message],
    }

    validateInsertion(queues, change)

    const committed = this.session.append({
      type: 'agent/inbox/spliced',
      data: change,
    })

    for (const inserted of committed.data.inserted)
      this.notifyInserted(inserted)
  }
}
