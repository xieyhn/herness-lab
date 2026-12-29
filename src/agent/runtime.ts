import type { RunResult, TurnInput } from './run.ts'
import type { RunControl } from './step.ts'
import { createAgentSession } from './session.ts'

export function createAgentRuntime<Result extends RunResult>(
  execute: (input: TurnInput, control: RunControl) => Promise<Result>,
) {
  const lifetime = new AbortController()
  const activeRuns = new Set<Promise<Result>>()

  function ensureOpen() {
    if (lifetime.signal.aborted)
      throw new Error(`Agent 已关闭`)
  }

  async function runTurn(input: TurnInput, options: Partial<RunControl>) {
    ensureOpen()

    const signal = options.signal
      ? AbortSignal.any([lifetime.signal, options.signal])
      : lifetime.signal

    const task = execute(input, { ...options, signal })
    activeRuns.add(task)

    try {
      return await task
    }
    finally {
      activeRuns.delete(task)
    }
  }

  function createSession() {
    ensureOpen()
    return createAgentSession(runTurn)
  }

  async function close() {
    lifetime.abort()
    await Promise.allSettled(activeRuns)
  }

  return { createSession, close }
}
