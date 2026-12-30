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

  function activate(signal: AbortSignal) {
    activeSignal = signal
  }

  function prepareBatch() {
    const first = pending[0]
    if (!first)
      return

    const count = pending.length

    function confirmIncluded(step: number) {
      // 只确认领取时的队首批次，重复确认不能移除后来收到的消息。
      if (pending[0] !== first)
        return

      for (const item of pending.splice(0, count))
        item.resolve({ status: 'included', step })
    }

    return {
      messages: pending.map(item => item.message),
      confirmIncluded,
    }
  }

  function close() {
    activeSignal = undefined

    const unused = pending.splice(0)

    for (const item of unused)
      item.resolve({ status: 'unused' })

    return unused.length
  }

  return {
    activate,
    steer,
    prepareBatch,
    close,
    pendingCount: () => pending.length,
  }
}

export type TurnInbox = ReturnType<typeof createTurnInbox>
