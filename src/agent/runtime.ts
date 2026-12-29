import type { RunResult, TurnInput } from './run.ts'
import type { RunControl } from './step.ts'
import type { SessionCatalog } from './store.ts'
import { createAgentSession } from './session.ts'

export function createAgentRuntime<Result extends RunResult>(
  catalog: SessionCatalog,
  execute: (input: TurnInput, control: RunControl) => Promise<Result>,
) {
  type Session = ReturnType<typeof createAgentSession<Result>>

  const openSessions = new Map<string, Session>()
  const lifetime = new AbortController()
  const activeQueues = new Set<Promise<void>>()

  function ensureRuntimeOpen() {
    if (lifetime.signal.aborted)
      throw new Error(`Agent 已关闭`)
  }

  function runTurn(input: TurnInput, options: Partial<RunControl>) {
    ensureRuntimeOpen()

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

  function openSession(id: string) {
    ensureRuntimeOpen()

    const active = openSessions.get(id)

    if (active)
      return active

    const store = catalog.open(id)

    const session = createAgentSession(runTurn, store, {
      ensureOpen: () => {
        ensureRuntimeOpen()

        if (openSessions.get(id) !== session)
          throw new Error(`会话已关闭`)
      },

      track,
    })

    openSessions.set(id, session)

    return session
  }

  function createSession() {
    ensureRuntimeOpen()

    return openSession(catalog.create())
  }

  function listSessions() {
    ensureRuntimeOpen()

    return catalog.list()
  }

  function renameSession(id: string, title: string) {
    ensureRuntimeOpen()

    catalog.rename(id, title)
  }

  function closeSession(id: string) {
    ensureRuntimeOpen()

    if (openSessions.get(id)?.isBusy())
      throw new Error('会话仍有任务，请等待任务结束后再关闭')

    openSessions.delete(id)
  }

  async function close() {
    lifetime.abort()
    await Promise.allSettled(activeQueues)
    openSessions.clear()
  }

  return {
    createSession,
    openSession,
    listSessions,
    renameSession,
    closeSession,
    close,
  }
}
