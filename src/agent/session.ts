import type { ModelMessage, UserModelMessage } from 'ai'
import type { TurnInbox } from './inbox.ts'
import type { RunResult, TurnInput } from './run.ts'
import type { RunControl } from './step.ts'
import type { SessionStore } from './store.ts'
import { createTurnInbox } from './inbox.ts'

export type Turn<Result> = Result & {
  userMessage: UserModelMessage
  unusedSupplementCount: number
}

interface QueuedTurn<Result> {
  prompt: string
  options: Partial<RunControl>
  inbox: TurnInbox
  done: PromiseWithResolvers<Turn<Result>>
}

export function createAgentSession<Result extends RunResult>(
  runTurn: (input: TurnInput, options: Partial<RunControl>) => Promise<Result>,
  store: SessionStore,
  lifecycle: {
    ensureOpen: () => void
    track: (task: Promise<void>) => Promise<void>
  },
) {
  const queue: QueuedTurn<Result>[] = []

  function buildHistory(): ModelMessage[] {
    return store.getTurns().flatMap((turn) => {
      const output = turn.steps.flatMap((step) => {
        if (!step.outputMessages.length)
          return []

        return [
          ...step.supplements,
          ...step.outputMessages,
        ]
      })

      return output.length
        ? [turn.userMessage, ...output]
        : []
    })
  }

  async function drain() {
    while (true) {
      const current = queue[0]

      if (!current)
        return

      const { prompt, options, inbox, done } = current

      try {
        lifecycle.ensureOpen()
        store.checkReady()

        const userMessage: UserModelMessage = {
          role: 'user',
          content: prompt,
        }

        const messages = buildHistory()
        messages.push(userMessage)

        const { record, finish } = store.prepareTurn(userMessage)
        const result = await runTurn({ inputMessages: messages, inbox, record }, options)
        const turn = {
          ...result,
          userMessage,
          unusedSupplementCount: inbox.pendingCount(),
        }
        finish(turn)

        done.resolve(turn)
      }
      catch (error) {
        done.reject(error)
      }
      finally {
        inbox.close()
        queue.shift()
      }
    }
  }

  function start(prompt: string, options: Partial<RunControl> = {}) {
    const inbox = createTurnInbox()
    const done = Promise.withResolvers<Turn<Result>>()

    queue.push({ prompt, options, inbox, done })

    if (queue.length === 1)
      void lifecycle.track(drain())

    return { result: done.promise, steer: inbox.steer }
  }

  function run(prompt: string, options: Partial<RunControl> = {}) {
    return start(prompt, options).result
  }

  function getTurns() {
    lifecycle.ensureOpen()

    return store.getTurns()
  }

  return {
    id: store.id,
    start,
    run,
    getTurns,
    isBusy: () => queue.length > 0,
  }
}
