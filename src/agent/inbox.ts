import type { UserModelMessage } from 'ai'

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

  function beginStep(step: number, signal: AbortSignal) {
    activeSignal = signal

    const batch = pending.splice(0)

    for (const item of batch)
      item.resolve({ status: 'included', step })

    return batch.map(item => item.message)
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
    hasPending: () => pending.length > 0,
  }
}

export type TurnInbox = ReturnType<typeof createTurnInbox>
