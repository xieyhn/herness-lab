import type { UserMessage } from '../message/user-message.ts'
import type { SessionEvent } from '../session/events.ts'
import type { Session } from '../session/session.ts'
import type { InboxSplice, InboxTarget } from '../session/types.ts'
import { frozenSnapshot } from '../shared/snapshot.ts'

export type InboxQueues = Readonly<
  Record<InboxTarget, readonly UserMessage[]>
>

export interface InboxState {
  readonly queues: InboxQueues
  readonly pendingClaims: readonly UserMessage[]
  readonly interruptedClaims: readonly UserMessage[]
}

export interface InboxNotifications {
  inserted: (message: UserMessage) => void
  claimed: (message: UserMessage, turn: number) => void
  discarded: (message: UserMessage) => void
}

export const initialInbox = frozenSnapshot<InboxState>({
  queues: {
    'next-turn': [],
    'next-step': [],
  },
  // 当前运行中已经领取、尚未确认的消息
  pendingClaims: [],
  // 上一次中断遗留的未确认消息
  interruptedClaims: [],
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
  if (event.type === 'session/end-seed' && event.data.inherited) {
    if (!state.pendingClaims.length && !state.interruptedClaims.length)
      return state

    return Object.freeze({
      ...initialInbox,
      queues: state.queues,
    })
  }

  if (event.type === 'step/start' && state.pendingClaims.length) {
    return Object.freeze({
      ...state,
      pendingClaims: initialInbox.pendingClaims,
    })
  }

  if (
    event.type === 'turn/end'
    && (state.pendingClaims.length || state.interruptedClaims.length)
  ) {
    return Object.freeze<InboxState>({
      queues: state.queues,
      pendingClaims: initialInbox.pendingClaims,
      interruptedClaims: event.data.reason === 'interrupted'
        ? state.pendingClaims
        : initialInbox.interruptedClaims,
    })
  }

  if (event.type !== 'agent/inbox/spliced')
    return state

  const { queues, removed } = applySplice(state.queues, event.data)

  // 纯插入操作
  if (!removed.length)
    return Object.freeze({ ...state, queues })

  // 主动撤回
  if (event.data.outcome === 'canceled') {
    const discardedIds = new Set(removed.map(message => message.id))

    for (const { id } of event.data.inserted)
      discardedIds.delete(id)

    const keep = (message: UserMessage) => !discardedIds.has(message.id)

    return Object.freeze<InboxState>({
      queues,
      pendingClaims: Object.freeze(state.pendingClaims.filter(keep)),
      interruptedClaims: Object.freeze(state.interruptedClaims.filter(keep)),
    })
  }

  return Object.freeze<InboxState>({
    ...state,
    queues,
    pendingClaims: Object.freeze(state.pendingClaims.concat(removed)),
  })
}

export class AgentInbox {
  private currentClaimDiscarded = false

  constructor(
    private readonly session: Session,
    private readonly readState: () => InboxState,
    private readonly notify: InboxNotifications,
  ) {}

  get nextTurn() {
    return this.readState().queues['next-turn']
  }

  get nextStep() {
    return this.readState().queues['next-step']
  }

  get hasPending() {
    return this.nextTurn.length > 0 || this.nextStep.length > 0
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

    if (change.outcome === 'canceled') {
      for (const message of removed)
        this.notify.discarded(message)
    }

    for (const message of event.data.inserted)
      this.notify.inserted(message)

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

  private discard(
    target: InboxTarget,
    start: number,
    removedCount: number,
  ) {
    if (removedCount === 0)
      return

    this.commitSplice({
      target,
      start,
      removedCount,
      inserted: [],
      outcome: 'canceled',
    })
  }

  remove(messageId: UserMessage['id']) {
    const { queues } = this.readState()

    for (const target of ['next-turn', 'next-step'] as const) {
      const index = queues[target].findIndex(message => message.id === messageId)

      if (index === -1)
        continue

      this.discard(target, index, 1)

      return true
    }

    return false
  }

  clear() {
    this.currentClaimDiscarded = true

    this.discard('next-step', 0, this.nextStep.length)
    this.discard('next-turn', 0, this.nextTurn.length)
  }

  claim(boundary: InboxTarget, turn: number) {
    this.currentClaimDiscarded = false

    const batch = this.take('next-step')

    if (boundary === 'next-turn')
      batch.push(...this.take('next-turn'))

    for (const message of batch)
      this.notify.claimed(message, turn)

    return batch
  }

  private requeueClaims(source: 'pendingClaims' | 'interruptedClaims') {
    const state = this.readState()
    const claims = state[source]

    if (!claims.length)
      return

    const queueIds = collectQueuedIds(state.queues)
    const inserted = claims.filter(message => !queueIds.has(message.id))

    if (inserted.length) {
      this.commitSplice({ target: 'next-turn', start: 0, inserted })
    }
  }

  returnClaims() {
    if (!this.currentClaimDiscarded)
      this.requeueClaims('pendingClaims')
  }

  restoreInterrupted() {
    this.requeueClaims('interruptedClaims')
  }
}
