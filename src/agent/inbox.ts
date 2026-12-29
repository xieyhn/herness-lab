import type { UserModelMessage } from 'ai'
import type { RecordProgress } from './store.ts'

type Delivery = { status: 'included', step: number } | { status: 'not-active' | 'unused' }

interface PendingMessage {
  message: UserModelMessage
  resolve: (delivery: Delivery) => void
}

export function createTurnInbox() {
  const pending: PendingMessage[] = []
  let activeSignal: AbortSignal | undefined

  async function steer(text: string): Promise<Delivery> {
    if (!activeSignal || activeSignal.aborted)
      return { status: 'not-active' }

    const { promise, resolve } = Promise.withResolvers<Delivery>()

    pending.push({
      message: { role: 'user', content: text },
      resolve,
    })

    return promise
  }

  function beginStep(step: number, signal: AbortSignal, record: RecordProgress) {
    activeSignal = signal

    const supplements = pending.map(item => item.message)

    record({ type: 'step-start', supplements })

    for (const item of pending.splice(0))
      item.resolve({ status: 'included', step })

    return supplements
  }

  function close() {
    activeSignal = undefined

    for (const item of pending.splice(0))
      item.resolve({ status: 'unused' })
  }

  return {
    steer,
    beginStep,
    close,
    pendingCount: () => pending.length,
  }
}

export type TurnInbox = ReturnType<typeof createTurnInbox>
