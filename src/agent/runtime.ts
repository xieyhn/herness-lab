import type { Model } from './model-catalog.ts'
import type { Session, SessionDefinition } from './session.ts'
import type { SessionCatalog } from './store.ts'
import { createSession } from './session.ts'

interface SessionEntry {
  session: Promise<Session>
  dispose?: () => Promise<void>
  releasing?: Promise<void>
}

export function createRuntime(
  sessionCatalog: SessionCatalog,
  definition: SessionDefinition,
) {
  const sessions = new Map<string, SessionEntry>()
  const lifetime = new AbortController()
  const { signal } = lifetime
  const catalogTasks = new Set<Promise<unknown>>()

  async function runCatalogOperation<T>(operation: () => Promise<T>) {
    signal.throwIfAborted()
    const task = operation()
    catalogTasks.add(task)

    try {
      return await task
    }
    finally {
      catalogTasks.delete(task)
    }
  }

  async function openSession(id: string) {
    signal.throwIfAborted()

    const existing = sessions.get(id)

    if (existing?.releasing) {
      await existing.releasing
      return openSession(id)
    }

    if (existing)
      return existing.session

    const entry: SessionEntry = {
      session: sessionCatalog.open(id).then((store) => {
        signal.throwIfAborted()
        if (entry.releasing)
          throw new Error('会话在打开期间已释放，请重新打开')

        const { session, dispose } = createSession({
          definition,
          store,
          runtimeSignal: signal,
        })
        entry.dispose = dispose
        return session
      }),
    }
    sessions.set(id, entry)

    try {
      return await entry.session
    }
    catch (error) {
      if (!entry.releasing)
        sessions.delete(id)
      throw error
    }
  }

  function releaseEntry(id: string, entry: SessionEntry) {
    if (entry.releasing)
      return entry.releasing

    // 已打开的实例立即停止接收命令，尚在打开的实例等待存储操作结束。
    const completion = entry.dispose?.() ?? Promise.allSettled([entry.session])
    entry.releasing = completion.then(() => {
      sessions.delete(id)
    })
    return entry.releasing
  }

  async function releaseSession(id: string) {
    signal.throwIfAborted()
    const entry = sessions.get(id)
    if (entry)
      await releaseEntry(id, entry)
  }

  async function createAndOpenSession({ profileId, model }: { profileId: string, model?: Model }) {
    const id = await runCatalogOperation(async () => {
      const ref = await definition.resolveModel(profileId, signal, model)
      signal.throwIfAborted()
      return sessionCatalog.create(ref, profileId)
    })

    return openSession(id)
  }

  async function forkSession(sourceId: string, turnId: number) {
    const id = await runCatalogOperation(() => sessionCatalog.fork(sourceId, turnId))
    return openSession(id)
  }

  function listSessions() {
    return runCatalogOperation(() => sessionCatalog.list())
  }

  async function renameSession(id: string, title: string) {
    const name = title.trim()
    if (!name)
      throw new Error('会话标题不能为空')

    return runCatalogOperation(() => sessionCatalog.rename(id, name))
  }

  function getTurns(id: string) {
    return runCatalogOperation(() => sessionCatalog.getTurns(id))
  }

  async function close() {
    lifetime.abort(new Error('Harness 已关闭'))
    const releases = Array.from(sessions, ([id, entry]) => releaseEntry(id, entry))
    await Promise.allSettled([
      ...catalogTasks,
      ...releases,
    ])
  }

  return {
    createSession: createAndOpenSession,
    forkSession,
    openSession,
    releaseSession,
    listSessions,
    renameSession,
    getTurns,
    close,
  }
}
