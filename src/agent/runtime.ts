import type { RunResult, TurnInput } from './run.ts'
import type { RunControl } from './step.ts'
import type { SessionStore } from './store.ts'
import { createAgentSession } from './session.ts'

export function createAgentRuntime<Result extends RunResult>(
  execute: (input: TurnInput, control: RunControl) => Promise<Result>,
) {
  const lifetime = new AbortController()
  const activeQueues = new Set<Promise<void>>()

  function ensureOpen() {
    if (lifetime.signal.aborted)
      throw new Error(`Agent 已关闭`)
  }

  function runTurn(input: TurnInput, options: Partial<RunControl>) {
    ensureOpen()

    const signal = options.signal
      ? AbortSignal.any([lifetime.signal, options.signal])
      : lifetime.signal

    return execute(input, { ...options, signal })
  }

  async function track(task: Promise<void>) {
    activeQueues.add(task)

    try {
      await task
    }
    finally {
      activeQueues.delete(task)
    }
  }

  function createSession(store: SessionStore) {
    ensureOpen()
    store.checkReady()

    return createAgentSession(runTurn, store, {
      ensureOpen,
      track,
    })
  }

  async function close() {
    lifetime.abort()
    await Promise.allSettled(activeQueues)
  }

  return { createSession, close }
}
