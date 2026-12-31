import type { TurnOptions } from './agent-loop.ts'
import type { ApprovalReply, PausedTurnRef, StepApprovalDetails } from './approvals.ts'
import type { Model } from './model-catalog.ts'
import type { Session, SessionDefinition, SessionHandle, Turn } from './session.ts'
import type { SessionCatalog, SessionOpening } from './store.ts'
import { approvalReplySchema, pausedTurnRefSchema } from './approvals.ts'
import { createSession } from './session.ts'

interface SessionEntry {
  opening: Promise<SessionOpening>
  waiters: number
  handle?: SessionHandle
  releasing?: Promise<void>
}

export function createRuntime(
  sessionCatalog: SessionCatalog,
  definition: SessionDefinition,
) {
  const sessionEntries = new Map<string, SessionEntry>()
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

  async function withSession<T>(
    id: string,
    use: (handle: SessionHandle) => T | Promise<T>,
    resumeRef?: PausedTurnRef,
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
      }
      sessionEntries.set(id, entry)
    }

    entry.waiters++
    try {
      const { store, assertCanOpen } = await entry.opening
      signal.throwIfAborted()
      if (entry.releasing)
        throw new Error('会话在打开期间已释放，请重新打开')

      assertCanOpen(resumeRef)
      entry.handle ??= createSession({ definition, store, runtimeSignal: signal })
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

    // 已打开的实例立即停止接收命令，尚在打开的实例等待存储操作结束。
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

  function getStepApprovalDetails(sessionId: string): Promise<StepApprovalDetails | null> {
    return runCatalogOperation(() => sessionCatalog.getStepApprovalDetails(sessionId))
  }

  function decideApproval(sessionId: string, reply: ApprovalReply): Promise<void> {
    return runCatalogOperation(() => sessionCatalog.decideApproval(sessionId, approvalReplySchema.parse(reply)))
  }

  function cancelTurn(ref: PausedTurnRef): Promise<void> {
    return runCatalogOperation(() => sessionCatalog.cancelTurn(pausedTurnRefSchema.parse(ref)))
  }

  async function resumeTurn(ref: PausedTurnRef, options: TurnOptions = {}): Promise<Turn> {
    const pauseRef = pausedTurnRefSchema.parse(ref)
    options.signal?.throwIfAborted()
    return withSession(pauseRef.sessionId, handle => handle.resumeTurn(pauseRef, options), pauseRef)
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
    const releases = Array.from(sessionEntries, ([id, entry]) => releaseSessionEntry(id, entry))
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
    getStepApprovalDetails,
    decideApproval,
    cancelTurn,
    resumeTurn,
    close,
  }
}
