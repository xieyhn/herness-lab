import type { TurnOptions } from './agent-loop.ts'
import type { ApprovalReply } from './approvals.ts'
import type { Model } from './model-catalog.ts'
import type { PauseRef } from './pauses.ts'
import type { Session, SessionDefinition, SessionHandle, Turn } from './session.ts'
import type {
  CancelOutcome,
  SavedTurn,
  SessionCatalog,
  SessionListItem,
  SessionOpening,
  SessionState,
} from './store.ts'
import { approvalReplySchema } from './approvals.ts'
import { pauseRefSchema } from './pauses.ts'
import { createSession } from './session.ts'

interface SessionEntry {
  opening: Promise<SessionOpening>
  waiters: number
  runningTurn: number | null
  handle?: SessionHandle
  releasing?: Promise<void>
}

export function createRuntime(sessionCatalog: SessionCatalog, definition: SessionDefinition) {
  const sessionEntries = new Map<string, SessionEntry>()
  const lifetime = new AbortController()
  const { signal } = lifetime
  const catalogTasks = new Set<Promise<unknown>>()
  const ownership = sessionCatalog.acquireRuntime(id => sessionEntries.get(id)?.runningTurn ?? undefined)
  let closing: Promise<void> | undefined

  async function runCatalogOperation<T>(operation: () => Promise<T>): Promise<T> {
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

  async function withSession<T>(
    id: string,
    use: (handle: SessionHandle) => T | Promise<T>,
    resumeRef?: PauseRef,
  ): Promise<T> {
    signal.throwIfAborted()
    let entry = sessionEntries.get(id)

    if (entry?.releasing) {
      await entry.releasing
      return withSession(id, use, resumeRef)
    }

    // 已打开时同步提交命令，避免后续提问或回收先于恢复进入队列。
    if (entry?.handle)
      return use(entry.handle)

    if (!entry) {
      entry = {
        opening: sessionCatalog.open(id),
        waiters: 0,
        runningTurn: null,
      }
      sessionEntries.set(id, entry)
    }

    entry.waiters++
    try {
      const { store, assertCanOpen } = await entry.opening
      signal.throwIfAborted()
      if (entry.releasing)
        throw new Error('会话在打开期间已释放，请重新打开会话')

      assertCanOpen(resumeRef)
      entry.handle ??= createSession({
        definition,
        store,
        runtimeSignal: signal,
        setRunning(turnId) {
          entry.runningTurn = turnId
        },
      })
    }
    finally {
      // 一个请求校验失败时，其他等待者仍可能成功打开同一个实例。
      entry.waiters--
      if (!entry.waiters && !entry.handle && !entry.releasing)
        sessionEntries.delete(id)
    }

    return use(entry.handle)
  }

  function releaseSessionEntry(id: string, entry: SessionEntry): Promise<void> {
    if (entry.releasing)
      return entry.releasing

    const completion = entry.handle?.dispose() ?? Promise.allSettled([entry.opening])
    entry.releasing = completion.then(() => {
      sessionEntries.delete(id)
    })
    return entry.releasing
  }

  async function releaseSession(id: string): Promise<void> {
    signal.throwIfAborted()
    const entry = sessionEntries.get(id)
    if (entry)
      await releaseSessionEntry(id, entry)
  }

  function openSession(id: string): Promise<Session> {
    return withSession(id, handle => handle.session)
  }

  function getSessionState(sessionId: string): Promise<SessionState> {
    return runCatalogOperation(() => sessionCatalog.getSessionState(sessionId))
  }

  async function decideApproval(ref: PauseRef, reply: ApprovalReply): Promise<void> {
    const pause = pauseRefSchema.parse(ref)
    const decision = approvalReplySchema.parse(reply)
    return runCatalogOperation(() => sessionCatalog.decideApproval(pause, decision))
  }

  async function cancelTurn(ref: PauseRef): Promise<CancelOutcome> {
    const pause = pauseRefSchema.parse(ref)
    return runCatalogOperation(() => sessionCatalog.cancelTurn(pause))
  }

  async function resumeSession(ref: PauseRef, options: TurnOptions = {}): Promise<Turn> {
    const pause = pauseRefSchema.parse(ref)
    options.signal?.throwIfAborted()
    return withSession(
      pause.sessionId,
      handle => handle.resumeSession(pause, options),
      pause,
    )
  }

  async function createAndOpenSession({ profileId, model }: { profileId: string, model?: Model }): Promise<Session> {
    const id = await runCatalogOperation(async () => {
      const ref = await definition.resolveModel(profileId, signal, model)
      signal.throwIfAborted()
      return sessionCatalog.create(ref, profileId)
    })

    return openSession(id)
  }

  async function forkSession(sourceId: string, turnId: number): Promise<Session> {
    const id = await runCatalogOperation(() => sessionCatalog.fork(sourceId, turnId))
    return openSession(id)
  }

  function listSessions(): Promise<SessionListItem[]> {
    return runCatalogOperation(() => sessionCatalog.list())
  }

  async function renameSession(id: string, title: string): Promise<void> {
    const name = title.trim()
    if (!name)
      throw new Error('会话标题不能为空')

    return runCatalogOperation(() => sessionCatalog.rename(id, name))
  }

  function getTurns(id: string): Promise<SavedTurn[]> {
    return runCatalogOperation(() => sessionCatalog.getTurns(id))
  }

  async function drain(): Promise<void> {
    const releases = Array.from(sessionEntries, ([id, entry]) => releaseSessionEntry(id, entry))
    await Promise.allSettled([
      ...catalogTasks,
      ...releases,
    ])
    ownership.release()
  }

  function close(): Promise<void> {
    if (!closing) {
      // abort 监听器可能再次调用 close。先保存同一个关闭任务，再同步拒绝新命令。
      closing = Promise.resolve().then(drain)
      lifetime.abort(new Error('Harness 已关闭'))
    }

    return closing
  }

  return {
    createSession: createAndOpenSession,
    forkSession,
    openSession,
    releaseSession,
    listSessions,
    renameSession,
    getTurns,
    getSessionState,
    decideApproval,
    cancelTurn,
    resumeSession,
    close,
  }
}
