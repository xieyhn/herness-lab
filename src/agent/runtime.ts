import type { ModelMessage } from 'ai'
import type { RunResult } from './run.ts'
import type { RunControl } from './step.ts'
import { createAgentSession } from './session.ts'

export function createAgentRuntime<Result extends RunResult>(
  execute: (messages: ModelMessage[], control: RunControl) => Promise<Result>,
) {
  const lifetime = new AbortController()
  const activeRuns = new Set<Promise<Result>>()

  function ensureOpen() {
    if (lifetime.signal.aborted)
      throw new Error(`Agent 已关闭`)
  }

  async function runTurn(messages: ModelMessage[], options: Partial<RunControl>) {
    ensureOpen()

    const signal = options.signal
      ? AbortSignal.any([lifetime.signal, options.signal])
      : lifetime.signal

    const task = execute(messages, { ...options, signal })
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
