import type { SessionCatalog, SessionState } from '../src/agent/store.ts'
import { fork, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, expect, it, vi } from 'vitest'
import z from 'zod'
import { RuntimeInUseError, TurnConflictError } from '../src/agent/store.ts'
import { defineTool } from '../src/agent/tool-catalog.ts'
import { createHarness } from '../src/harness.ts'
import { createSqliteSessionCatalog } from '../src/storage/sqlite-catalog.ts'
import { scriptedModel, toolModel } from './model.ts'
import { workerExit } from './runtime-worker.ts'
import { emptyWorkspace } from './test-workspace.ts'

function open(sessionCatalog: SessionCatalog) {
  const model = scriptedModel(() => [])
  const resolveProfile = vi.fn(async () => ({
    instructions: '测试',
    defaultModel: model,
    tools: {},
    workspace: await emptyWorkspace,
  }))

  const h = createHarness({
    sessionCatalog,
    models: [model],
    tools: {},
    resolveProfile,
  })

  return {
    ...h,
    model,
    resolveProfile,
    [Symbol.asyncDispose]: h.close,
  }
}

function runWorker(file: string): number {
  const child = spawnSync(process.execPath, [
    '--import',
    'tsx/esm',
    join(import.meta.dirname, 'runtime-worker.ts'),
    file,
  ], { encoding: 'utf8', timeout: 12_000 })

  if (child.error)
    throw child.error
  if (child.status !== workerExit.interruptedDuringStream && child.status !== workerExit.runtimeInUse)
    throw new Error(`运行锁子进程退出异常，退出码 ${child.status}，信号 ${child.signal}`)

  return child.status
}

it('两个进程同时首次打开空库，只有一方能初始化和持有执行权', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'runtime-cold-'))
  const file = join(root.path, 'history.sqlite')
  const workers = Array.from({ length: 2 }, () => {
    const child = fork(join(import.meta.dirname, 'runtime-worker.ts'), [file, 'compete'], {
      execArgv: ['--import', 'tsx/esm'],
      timeout: 12_000,
    })
    const exit = once(child, 'exit').then(([code]) => code)
    function nextEvent(): Promise<unknown> {
      return Promise.race([
        once(child, 'message').then(([message]) => message),
        exit,
      ])
    }

    return { child, exit, nextEvent }
  })

  try {
    const ready = await Promise.all(workers.map(worker => worker.nextEvent()))
    expect(ready).toEqual(['ready', 'ready'])

    const results = workers.map(worker => worker.nextEvent())
    for (const { child } of workers)
      child.send('start')

    const outcomes = await Promise.all(results)
    expect(outcomes).toContain('acquired')
    expect(outcomes).toContain(workerExit.runtimeInUse)

    for (const { child } of workers) {
      if (child.connected)
        child.send('close')
    }
    expect(await Promise.all(workers.map(worker => worker.exit))).toContain(0)
  }
  finally {
    for (const { child } of workers)
      child.kill()
    await Promise.allSettled(workers.map(worker => worker.exit))
  }

  using db = new DatabaseSync(file)
  await using h = open(createSqliteSessionCatalog(db))
  expect(await h.listSessions()).toEqual([])
}, 15_000)

it('私有内存库按连接独占，同一连接重复创建失败，旧会话不能借下一个实例的权限写入', async () => {
  using db = new DatabaseSync(':memory:')
  using independent = new DatabaseSync(':memory:')
  const catalog = createSqliteSessionCatalog(db)
  const observer = createSqliteSessionCatalog(db)

  expect(await catalog.list()).toEqual([])
  expect(db.prepare('SELECT count(*) AS n FROM sqlite_schema').get()?.n).toBe(0)

  await using first = open(catalog)
  await using other = open(createSqliteSessionCatalog(independent))
  const session = await first.createSession({ profileId: 'demo' })
  const { store } = await catalog.open(session.id)

  expect(() => open(catalog)).toThrow(RuntimeInUseError)
  expect(() => open(observer)).toThrow(RuntimeInUseError)
  expect(await other.listSessions()).toEqual([])
  expect(await observer.getSessionState(session.id)).toEqual({ status: 'idle' })
  await expect(observer.rename(session.id, '无权改名')).rejects.toThrow('未取得执行权')
  await expect(observer.open(session.id)).rejects.toThrow('未取得执行权')

  await first.close()
  await using second = open(catalog)
  await first.close()
  expect(() => open(observer)).toThrow(RuntimeInUseError)
  await expect(store.setModel(second.model)).rejects.toBeInstanceOf(TurnConflictError)
  await expect(session.runTurn('旧引用')).rejects.toThrow('Harness 已关闭')
  expect(await second.getTurns(session.id)).toEqual([])
})

it('运行锁文件无法打开时保留 SQLite 错误，主库尚未建表', () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'runtime-lock-'))
  const file = join(root.path, 'history.sqlite')
  using db = new DatabaseSync(file)
  mkdirSync(`${file}.runtime.sqlite`)

  const catalog = createSqliteSessionCatalog(db)
  expect(() => open(catalog)).toThrow(/unable to open database file/u)
  expect(db.prepare('SELECT count(*) AS n FROM sqlite_schema').get()?.n).toBe(0)
})

it('文件库初始化失败时释放锁，后续启动可取得执行权，独立只读连接仍可查看历史', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'runtime-init-'))
  const file = join(root.path, 'history.sqlite')
  using first = new DatabaseSync(file)
  using second = new DatabaseSync(file)
  const a = createSqliteSessionCatalog(first)
  const b = createSqliteSessionCatalog(second)

  first.exec('PRAGMA query_only = ON')
  expect(() => open(a)).toThrow(/readonly/u)
  await using h = open(b)
  const session = await h.createSession({ profileId: 'demo' })
  await session.runTurn('第一轮')

  // 模拟主库正在独占建表。竞争者必须在读取主库结构之前发现运行锁。
  second.exec('BEGIN EXCLUSIVE')
  try {
    expect(() => open(createSqliteSessionCatalog(first))).toThrow(RuntimeInUseError)
  }
  finally {
    second.exec('ROLLBACK')
  }

  using reader = new DatabaseSync(file, { readOnly: true })
  const observer = createSqliteSessionCatalog(reader)
  expect(await observer.list()).toEqual(await h.listSessions())
  expect(await observer.getTurns(session.id)).toEqual(await h.getTurns(session.id))
})

it('工具执行和关闭期间拒绝其他进程接手，在途结果提交后才允许重开', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'runtime-close-'))
  const file = join(root.path, 'history.sqlite')
  using db = new DatabaseSync(file)
  const model = toolModel('lookup')
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()

  const lookup = defineTool({
    description: '查询',
    hasSideEffects: false,
    inputSchema: z.strictObject({}),

    async execute() {
      entered.resolve()
      await release.promise
      return { type: 'text', value: '已确认' }
    },
  })

  const h = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [model],
    tools: { lookup },
    async resolveProfile() {
      return {
        defaultModel: model,
        instructions: '测试',
        tools: { lookup: 'allow' },
        workspace: await emptyWorkspace,
      }
    },
  })

  const session = await h.createSession({ profileId: 'demo' })
  const result = expect(session.runTurn('查询')).rejects.toThrow('Harness 已关闭')
  try {
    await entered.promise
    const running = await h.getSessionState(session.id)
    expect(running).toMatchObject({ status: 'running', cancelRequested: false })
    expect((await h.listSessions())[0]?.state).toEqual(running)

    const closing = h.close()
    expect(h.close()).toBe(closing)
    await Promise.resolve()
    expect(runWorker(file)).toBe(workerExit.runtimeInUse)
    expect(db.prepare('SELECT status FROM tool_attempts').all()).toEqual([
      { status: 'started' },
    ])
    expect(db.prepare('SELECT id FROM turn_pauses').all()).toEqual([])
  }
  finally {
    release.resolve()
    await Promise.all([
      result,
      h.close(),
    ])
  }

  expect(db.prepare('SELECT status FROM tool_attempts').all()).toEqual([
    { status: 'returned' },
  ])
  await using next = open(createSqliteSessionCatalog(db))
  expect(next.resolveProfile).not.toHaveBeenCalled()
  expect(model.doStreamCalls).toHaveLength(1)
})

it('模型流期间第二进程不能修复，持锁进程意外退出后可接管且不自动重发请求', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'runtime-model-'))
  const file = join(root.path, 'history.sqlite')
  using db = new DatabaseSync(file)
  const catalog = createSqliteSessionCatalog(db)
  await using first = open(catalog)
  const session = await first.createSession({ profileId: 'demo' })
  const statuses: number[] = []

  await session.runTurn('运行中', {
    onText: () => statuses.push(runWorker(file)),
  })
  expect(statuses).toEqual([workerExit.runtimeInUse])
  expect((await first.getTurns(session.id))[0]?.reason).toBe('stop')
  await first.close()

  expect(runWorker(file)).toBe(workerExit.interruptedDuringStream)
  const entry = (await catalog.list()).find(item => item.id !== session.id)
  assert.ok(entry?.state.status === 'blocked')
  expect(entry.state.reason).toBe('execution-unknown')
  expect(db.prepare('SELECT id FROM turn_pauses').all()).toEqual([])

  await using next = open(catalog)
  const state = await next.getSessionState(entry.id)
  assert.ok(state.status === 'paused')
  expect(state.pause).toMatchObject({
    reason: 'model-interruption',
    status: 'ready',
    attemptCount: 1,
  })
  expect(next.resolveProfile).not.toHaveBeenCalled()
  expect(next.model.doStreamCalls).toHaveLength(0)
  await next.resumeSession(state.pause)
  expect(next.model.doStreamCalls).toHaveLength(1)
  expect(await next.getSessionState(entry.id)).toEqual({ status: 'idle' })
}, 15_000)

it('单轮修复失败只阻止对应会话，历史仍可查，下次启动修复后恢复空闲', async () => {
  using db = new DatabaseSync(':memory:')
  const catalog = createSqliteSessionCatalog(db)
  await using first = open(catalog)
  const damaged = await first.createSession({ profileId: 'demo' })
  const healthy = await first.createSession({ profileId: 'demo' })
  await damaged.runTurn('尚未写入终态')
  await first.close()

  db.exec(`
    UPDATE turns SET reason = NULL, final_text = NULL;
    CREATE TEMP TRIGGER fail_repair BEFORE UPDATE OF reason ON turns
    WHEN OLD.id = 1
    BEGIN SELECT RAISE(ABORT, '修复中断'); END;
  `)

  await using second = open(catalog)
  const blocked = await second.getSessionState(damaged.id)
  expect(blocked).toEqual({ status: 'blocked', reason: 'repair-failed', turnId: 1 })
  expect((await second.listSessions()).find(item => item.id === damaged.id)?.state).toEqual(blocked)
  await expect(second.openSession(damaged.id)).rejects.toBeInstanceOf(TurnConflictError)
  expect(await second.getTurns(damaged.id)).toEqual([])
  expect(await second.getSessionState(healthy.id)).toEqual({ status: 'idle' })
  const working = await second.openSession(healthy.id)
  await working.runTurn('正常执行')
  expect(second.model.doStreamCalls).toHaveLength(1)
  await second.close()

  db.exec('DROP TRIGGER fail_repair')
  await using third = open(catalog)
  expect(await third.getSessionState(damaged.id)).toEqual({ status: 'idle' })
  expect((await third.getTurns(damaged.id))[0]?.reason).toBe('stop')
  expect(third.resolveProfile).not.toHaveBeenCalled()
})

function openWithApproval(db: DatabaseSync) {
  const model = toolModel('read')
  const execute = vi.fn(async () => ({ type: 'text' as const, value: '内容' }))
  const read = defineTool({
    description: '读取',
    hasSideEffects: false,
    inputSchema: z.strictObject({}),
    execute,
  })
  const catalog = createSqliteSessionCatalog(db)
  const h = createHarness({
    sessionCatalog: catalog,
    models: [model],
    tools: { read },
    async resolveProfile() {
      return {
        defaultModel: model,
        instructions: '测试',
        workspace: await emptyWorkspace,
        tools: { read: 'ask' },
      }
    },
  })

  return {
    ...h,
    catalog,
    execute,
    model,
    [Symbol.asyncDispose]: h.close,
  }
}

it('列表只提供当前暂停摘要，查看详情或答复审批不执行工具', async () => {
  using db = new DatabaseSync(':memory:')
  await using h = openWithApproval(db)
  const { execute, model } = h
  const session = await h.createSession({ profileId: 'demo' })
  const turn = await session.runTurn('读取')
  assert.ok(turn.status === 'paused')

  const waiting = await h.getSessionState(session.id)
  assert.ok(waiting.status === 'paused' && waiting.pause.reason === 'tool-approval')
  const request = waiting.pause.calls[0]?.approvalRequest
  assert.ok(request)

  const summary = {
    status: 'paused',
    pauseId: turn.pause.pauseId,
    turnId: turn.pause.turnId,
    reason: 'tool-approval',
    pauseStatus: 'waiting',
    cancelRequested: false,
  }
  expect((await h.listSessions())[0]?.state).toEqual(summary)

  await h.decideApproval(turn.pause, {
    id: request.id,
    decision: 'approved',
    decidedBy: 'reviewer',
  })
  expect((await h.listSessions())[0]?.state).toEqual({ ...summary, pauseStatus: 'ready' })
  expect(await h.getSessionState(session.id)).toMatchObject({
    status: 'paused',
    pause: { pauseId: turn.pause.pauseId, status: 'ready' },
  })
  expect(execute).not.toHaveBeenCalled()
  expect(model.doStreamCalls).toHaveLength(1)

  await h.resumeSession(turn.pause)
  expect(execute).toHaveBeenCalledTimes(1)
  expect((await h.listSessions())[0]?.state).toEqual({ status: 'idle' })
  expect(await h.getSessionState(session.id)).toEqual({ status: 'idle' })
})

it('建轮和接手提交后立即可见运行状态，审批暂停提交后立即可见暂停', async () => {
  using db = new DatabaseSync(':memory:')
  await using h = openWithApproval(db)
  const session = await h.createSession({ profileId: 'demo' })
  const snapshots: Promise<SessionState>[] = []

  // 在同步事务后的首个微任务查询，早于调用方 await 写入的后续逻辑。
  db.function('observe_state', () => {
    queueMicrotask(() => snapshots.push(h.getSessionState(session.id)))
    return null
  })
  db.exec(`
    CREATE TEMP TRIGGER observe_start AFTER INSERT ON turns
    BEGIN SELECT observe_state(); END;
    CREATE TEMP TRIGGER observe_pause AFTER INSERT ON turn_pauses
    BEGIN SELECT observe_state(); END;
    CREATE TEMP TRIGGER observe_resume AFTER UPDATE OF status ON turn_pauses
    WHEN NEW.status = 'resumed'
    BEGIN SELECT observe_state(); END;
  `)

  await session.runTurn('读取')
  const state = await h.getSessionState(session.id)
  assert.ok(state.status === 'paused' && state.pause.reason === 'tool-approval')
  const request = state.pause.calls[0]?.approvalRequest
  assert.ok(request)
  await h.decideApproval(state.pause, {
    id: request.id,
    decision: 'approved',
    decidedBy: 'reviewer',
  })
  await h.resumeSession(state.pause)

  const running = { status: 'running', turnId: state.pause.turnId, cancelRequested: false }
  expect(await Promise.all(snapshots)).toEqual([running, state, running])
})

it('原执行方修复失败后，现有暂停不能再答复、取消或接手', async () => {
  using db = new DatabaseSync(':memory:')
  await using h = openWithApproval(db)
  const session = await h.createSession({ profileId: 'demo' })
  await session.runTurn('读取')

  const state = await h.getSessionState(session.id)
  assert.ok(state.status === 'paused' && state.pause.reason === 'tool-approval')
  const { pause } = state
  const request = pause.calls[0]?.approvalRequest
  assert.ok(request)

  const { store } = await h.catalog.open(session.id)
  db.exec('UPDATE steps SET response_text = NULL')
  store.repairInterruptedTurn(pause.turnId)

  const blocked = { status: 'blocked', turnId: pause.turnId, reason: 'repair-failed' }
  expect(await h.getSessionState(session.id)).toEqual(blocked)
  expect((await h.listSessions())[0]?.state).toEqual(blocked)
  await expect(h.decideApproval(pause, {
    id: request.id,
    decision: 'approved',
    decidedBy: 'reviewer',
  })).rejects.toThrow('修复失败')
  await expect(h.resumeSession(pause)).rejects.toThrow('修复失败')
  await expect(h.cancelTurn(pause)).rejects.toThrow('修复失败')
  expect(h.execute).not.toHaveBeenCalled()
  expect(h.model.doStreamCalls).toHaveLength(1)
})
