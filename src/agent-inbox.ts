import type { InboxSplice, InboxTarget, SessionEvent } from './session-data.ts'
import type { Session } from './session.ts'
import type { UserMessage } from './user-message.ts'
import { frozenSnapshot } from './snapshot.ts'

export type InboxQueues = Readonly<
  Record<InboxTarget, readonly UserMessage[]>
>

export interface InboxState {
  readonly queues: InboxQueues
  readonly pendingClaims: readonly UserMessage[]
}

export const initialInbox = frozenSnapshot<InboxState>({
  queues: {
    'next-turn': [],
    'next-step': [],
  },
  pendingClaims: [],
})

function collectQueuedIds(queues: InboxQueues) {
  const ids = new Set<string>()

  for (const queue of Object.values(queues)) {
    for (const { id } of queue) {
      if (ids.has(id))
        throw new Error(`消息 ${id} 已在队列中`)
      ids.add(id)
    }
  }

  return ids
}

function applySplice(queues: InboxQueues, change: InboxSplice) {
  const { target, start, removedCount = 0, inserted } = change
  const current = queues[target]

  if (
    !Number.isSafeInteger(start)
    || start < 0
    || start > current.length
  ) {
    throw new Error(`无效的队列位置 ${start}`)
  }

  if (
    !Number.isSafeInteger(removedCount)
    || removedCount < 0
    || start + removedCount > current.length
  ) {
    throw new Error(`无效的移除数量 ${removedCount}`)
  }

  const updated = current.slice()
  const removed = updated.splice(start, removedCount, ...inserted)
  const next = Object.freeze({
    ...queues,
    [target]: Object.freeze(updated),
  })

  collectQueuedIds(next)

  return {
    queues: next,
    removed,
  }
}

export function advanceInbox(
  state: InboxState,
  event: SessionEvent,
): InboxState {
  if (event.type === 'step/start' || event.type === 'turn/end') {
    if (!state.pendingClaims.length)
      return state

    return Object.freeze({
      ...state,
      pendingClaims: initialInbox.pendingClaims,
    })
  }

  if (event.type !== 'agent/inbox/spliced')
    return state

  const { queues, removed } = applySplice(state.queues, event.data)
  const pendingClaims = removed.length
    ? Object.freeze([
        ...state.pendingClaims,
        ...removed,
      ])
    : state.pendingClaims

  return Object.freeze({
    queues,
    pendingClaims,
  })
}

export class AgentInbox {
  constructor(
    private readonly session: Session,
    private readonly readState: () => InboxState,
    private readonly notifyInserted: (message: UserMessage) => void,
    private readonly notifyClaimed: (message: UserMessage, turn: number) => void,
  ) {}

  get nextTurn() {
    return this.readState().queues['next-turn']
  }

  get nextStep() {
    return this.readState().queues['next-step']
  }

  append(target: InboxTarget, message: UserMessage) {
    const start = this.readState().queues[target].length

    this.commitSplice({
      target,
      start,
      inserted: [message],
    })
  }

  private commitSplice(change: InboxSplice) {
    const { removed } = applySplice(this.readState().queues, change)

    const event = this.session.append({
      type: 'agent/inbox/spliced',
      data: change,
    })

    for (const message of event.data.inserted)
      this.notifyInserted(message)

    return removed
  }

  private take(target: InboxTarget) {
    const size = this.readState().queues[target].length

    if (size === 0)
      return []

    const removedCount = target === 'next-step'
      ? size
      : 1

    return this.commitSplice({
      target,
      start: 0,
      removedCount,
      inserted: [],
    })
  }

  claim(boundary: InboxTarget, turn: number) {
    const batch = this.take('next-step')

    if (boundary === 'next-turn')
      batch.push(...this.take('next-turn'))

    for (const message of batch)
      this.notifyClaimed(message, turn)

    return batch
  }

  returnClaims() {
    const { queues, pendingClaims } = this.readState()

    if (!pendingClaims.length)
      return

    const queueIds = collectQueuedIds(queues)
    const inserted = pendingClaims.filter(message => !queueIds.has(message.id))

    if (inserted.length) {
      this.commitSplice({
        target: 'next-turn',
        start: 0,
        inserted,
      })
    }
  }
}
