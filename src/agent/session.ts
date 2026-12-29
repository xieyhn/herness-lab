import type { ModelMessage, UserModelMessage } from 'ai'
import type { TurnInbox } from './inbox.ts'
import type { RunResult, TurnInput } from './run.ts'
import type { RunControl } from './step.ts'
import type { SavedTurn, SessionStore } from './store.ts'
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
  runTurn: (input: TurnInput, control: RunControl) => Promise<Result>,
  store: SessionStore,
  lifecycle: {
    ensureOpen: () => void
    prepareControl: (options: Partial<RunControl>) => RunControl
    track: <T>(task: Promise<T>) => Promise<T>
  },
) {
  const queue: QueuedTurn<Result>[] = []

  function buildHistory(turns: SavedTurn[]): ModelMessage[] {
    return turns.flatMap((turn) => {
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

        const control = lifecycle.prepareControl(options)

        inbox.activate(control.signal)

        await store.checkReady()

        lifecycle.ensureOpen()

        const userMessage: UserModelMessage = {
          role: 'user',
          content: prompt,
        }

        const messages = buildHistory(await store.getTurns())
        messages.push(userMessage)

        const { record, finish } = store.prepareTurn(userMessage)
        const result = await runTurn(
          { inputMessages: messages, inbox, record },
          control,
        )
        const turn = {
          ...result,
          userMessage,
          unusedSupplementCount: inbox.close(),
        }
        await finish(turn)
        done.resolve(turn)
      }
      catch (error) {
        inbox.close()
        done.reject(error)
      }
      finally {
        queue.shift()
      }
    }
  }

  function start(prompt: string, options: Partial<RunControl> = {}) {
    lifecycle.ensureOpen()

    const inbox = createTurnInbox()
    const done = Promise.withResolvers<Turn<Result>>()

    queue.push({ prompt, options, inbox, done })

    if (queue.length === 1)
      void lifecycle.track(drain())

    return { result: done.promise, steer: inbox.steer }
  }

  async function run(prompt: string, options: Partial<RunControl> = {}) {
    return start(prompt, options).result
  }

  async function getTurns() {
    lifecycle.ensureOpen()

    return lifecycle.track(store.getTurns())
  }

  return {
    id: store.id,
    start,
    run,
    getTurns,
    isBusy: () => queue.length > 0,
  }
}
