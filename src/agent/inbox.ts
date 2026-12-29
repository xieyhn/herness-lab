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

  function activate(signal: AbortSignal) {
    activeSignal = signal
  }

  async function beginStep(
    step: number,
    record: RecordProgress,
  ) {
    const supplements = step === 1
      ? []
      : pending.map(item => item.message)

    await record({ type: 'step-start', stepNo: step, supplements })

    for (const item of pending.splice(0, supplements.length))
      item.resolve({ status: 'included', step })

    return supplements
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
    beginStep,
    close,
    pendingCount: () => pending.length,
  }
}

export type TurnInbox = ReturnType<typeof createTurnInbox>
