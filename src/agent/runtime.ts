import type { RunResult, TurnInput } from './run.ts'
import type { RunControl } from './step.ts'
import type { SessionCatalog, SessionSelection, TurnSnapshot } from './store.ts'
import { createAgentSession } from './session.ts'

export function createAgentRuntime<
  Config extends { snapshot: TurnSnapshot },
  Result extends RunResult,
>(
  catalog: SessionCatalog,
  resolveSelection: (selection: SessionSelection) => Config,
  execute: (config: Config, input: TurnInput, control: RunControl) => Promise<Result>,
) {
  type Session = ReturnType<typeof createAgentSession<Result>>

  const openSessions = new Map<string, Session>()
  const lifetime = new AbortController()
  const activeTasks = new Set<Promise<unknown>>()
  const openingSessions = new Map<string, Promise<Session>>()
  const configuring = new Set<string>()

  function ensureRuntimeOpen() {
    if (lifetime.signal.aborted)
      throw new Error(`Agent 已关闭`)
  }

  function prepareControl(id: string, options: Partial<RunControl>): RunControl {
    if (configuring.has(id))
      throw new Error('会话正在切换配置')

    const signal = options.signal
      ? AbortSignal.any([lifetime.signal, options.signal])
      : lifetime.signal

    return { ...options, signal }
  }

  async function track<T>(task: Promise<T>) {
    activeTasks.add(task)

    try {
      return await task
    }
    finally {
      activeTasks.delete(task)
    }
  }

  async function loadSession(id: string) {
    const store = await catalog.open(id)
    ensureRuntimeOpen()

    function prepareRun(selection: SessionSelection) {
      const config = resolveSelection(selection)

      return {
        snapshot: config.snapshot,

        run: (input: TurnInput, control: RunControl) => execute(config, input, control),
      }
    }

    const session = createAgentSession(prepareRun, store, {
      ensureOpen: () => {
        ensureRuntimeOpen()

        if (openSessions.get(id) !== session)
          throw new Error(`会话已关闭`)
      },

      prepareControl: options => prepareControl(id, options),

      track,
    })

    openSessions.set(id, session)

    return session
  }

  async function openSession(id: string) {
    ensureRuntimeOpen()

    const existing = openSessions.get(id) ?? openingSessions.get(id)

    if (existing)
      return existing

    const task = track(loadSession(id))

    openingSessions.set(id, task)

    try {
      return await task
    }
    finally {
      openingSessions.delete(id)
    }
  }

  async function createSession(selection = catalog.defaults) {
    ensureRuntimeOpen()

    resolveSelection(selection)

    const id = await track(catalog.create(selection))

    return openSession(id)
  }

  async function configureSession(id: string, selection: SessionSelection) {
    ensureRuntimeOpen()

    if (configuring.has(id) || openSessions.get(id)?.isBusy())
      throw new Error('会话忙碌，暂时不能切换配置')

    const next = { ...selection }

    resolveSelection(next)

    configuring.add(id)

    try {
      await openSession(id)

      ensureRuntimeOpen()

      await track(catalog.setSelection(id, next))
    }
    finally {
      configuring.delete(id)
    }
  }

  async function listSessions() {
    ensureRuntimeOpen()

    return track(catalog.list())
  }

  async function renameSession(id: string, title: string) {
    ensureRuntimeOpen()

    return track(catalog.rename(id, title))
  }

  function closeSession(id: string) {
    ensureRuntimeOpen()

    if (openingSessions.has(id) || configuring.has(id))
      throw new Error('会话正在打开或切换配置')

    if (openSessions.get(id)?.isBusy())
      throw new Error('会话仍有任务，请等待任务结束后再关闭')

    openSessions.delete(id)
  }

  async function close() {
    lifetime.abort()
    await Promise.allSettled(activeTasks)
    openSessions.clear()
  }

  return {
    createSession,
    configureSession,
    openSession,
    listSessions,
    renameSession,
    closeSession,
    close,
  }
}
