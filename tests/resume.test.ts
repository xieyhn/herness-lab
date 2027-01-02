import type { PauseRef } from '../src/agent/pauses.ts'
import type { ToolInputs } from '../src/agent/tool-catalog.ts'
import type { Profile } from '../src/harness.ts'
import type { Workspace } from '../src/workspace/workspace.ts'
import { randomUUID } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { MockLanguageModelV4 } from 'ai/test'
import { assert, expect, it, vi } from 'vitest'
import z from 'zod'
import { hasPendingApproval } from '../src/agent/approvals.ts'
import { IncompleteTurnError, TurnConflictError } from '../src/agent/store.ts'
import { defineTool } from '../src/agent/tool-catalog.ts'
import { createHarness } from '../src/harness.ts'
import { createSqliteSessionCatalog } from '../src/storage/sqlite-catalog.ts'
import { openWorkspace } from '../src/workspace/workspace.ts'
import { batchModel, scriptedModel, toolModel } from './model.ts'
import { getPause } from './pause.ts'
import { emptyWorkspace } from './test-workspace.ts'

function query(n: number, toolName = 'lookup') {
  return {
    toolName,
    input: { n },
  }
}

async function setup(model = toolModel('lookup', { n: 0 })) {
  const parse = vi.fn((n: number) => n + 1)
  const executed: number[] = []
  const workspaces: Workspace[] = []
  const tool = defineTool({
    hasSideEffects: false,
    description: '查询编号',
    inputSchema: z.strictObject({
      n: z.number().transform(parse),
    }),
    async execute({ n }, { workspace }) {
      executed.push(n)
      workspaces.push(workspace)
      return {
        type: 'text',
        value: String(n),
      }
    },
  })
  const tools = { lookup: tool, removed: tool, added: tool }
  const alternate = new MockLanguageModelV4({ modelId: 'alternate' })
  const profile: Profile<ToolInputs<typeof tools>> = {
    instructions: '原指令',
    defaultModel: model,
    workspace: await emptyWorkspace,
    tools: { lookup: 'ask' },
  }

  function open(db: DatabaseSync, maxSteps = 3) {
    const h = createHarness({
      sessionCatalog: createSqliteSessionCatalog(db),
      models: [model, alternate],
      tools,
      maxSteps,
      resolveProfile: async () => profile,
    })
    return { ...h, [Symbol.asyncDispose]: h.close }
  }

  return {
    model,
    alternate,
    executed,
    workspaces,
    parse,
    profile,
    open,
  }
}

async function decide(
  h: ReturnType<typeof createHarness>,
  sessionId: string,
  reject?: string,
): Promise<PauseRef> {
  const details = await getPause(h, sessionId)
  assert.ok(details?.reason === 'tool-approval')

  for (const { approvalRequest, toolCallId } of details.calls) {
    if (approvalRequest?.decision !== null)
      continue

    await h.decideApproval(details, {
      id: approvalRequest.id,
      decision: toolCallId === reject
        ? 'rejected'
        : 'approved',
      decidedBy: 'reviewer',
      comment: 'internal-note',
    })
  }

  return { sessionId, pauseId: details.pauseId }
}

it('等待审批和已答复的暂停在启动时立即可查，工具只在宿主继续后执行', async () => {
  using db = new DatabaseSync(':memory:')
  const { open, executed, model } = await setup()
  const first = open(db)
  const session = await first.createSession({ profileId: 'demo' })
  const turn = await session.runTurn('查询')
  assert.ok(turn.status === 'paused')

  await first.close()

  const pause = {
    sessionId: session.id,
    turnId: turn.pause.turnId,
    reason: 'tool-approval',
    pauseId: turn.pause.pauseId,
  }

  {
    await using waiting = open(db)
    expect(await waiting.getSessionState(session.id)).toMatchObject({
      status: 'paused',
      pause: { ...pause, status: 'waiting' },
    })

    await decide(waiting, session.id)

    expect(await getPause(waiting, session.id)).toMatchObject({ ...pause, status: 'ready' })
  }

  await using ready = open(db)
  expect(await getPause(ready, session.id)).toMatchObject({ ...pause, status: 'ready' })
  expect(await ready.getTurns(session.id)).toEqual([])
  expect(executed).toEqual([])
  expect(model.doStreamCalls).toHaveLength(1)

  const resumed = await ready.resumeSession(turn.pause)

  expect(resumed.status).toBe('finished')
  expect(executed).toEqual([1])
  expect(await ready.getSessionState(session.id)).toEqual({ status: 'idle' })
  expect((await ready.listSessions())[0]?.state).toEqual({ status: 'idle' })
})

it('重开分支后沿用原模型、指令、步数和历史，补充及工具结果只进入上下文一次', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'resume-'))
  const file = join(root.path, 'session.sqlite')
  const requests = [
    [],
    [
      query(0),
    ],
    [
      query(1),
    ],
  ]
  const model = scriptedModel(() => requests.shift() ?? [])
  const { open, profile, alternate, executed, workspaces, parse } = await setup(model)

  async function firstRun() {
    using db = new DatabaseSync(file)
    await using h = open(db, 3)
    const source = await h.createSession({ profileId: 'demo' })
    await source.runTurn('历史')
    const [prior] = await h.getTurns(source.id)
    assert.ok(prior)
    const branch = await h.forkSession(source.id, prior.id)
    const entered = Promise.withResolvers<void>()
    const proceed = Promise.withResolvers<void>()
    profile.tools.lookup = async ({ n }) => {
      if (n === 1) {
        entered.resolve()
        await proceed.promise
        return 'allow'
      }
      return 'ask'
    }
    const handle = branch.startTurn('继续')
    await entered.promise
    const delivery = handle.steer('补充')
    proceed.resolve()
    expect(await delivery).toEqual({ status: 'included', step: 2 })
    const turn = await handle.result
    assert.ok(turn.status === 'paused')
    expect(turn.pause).toMatchObject({ sessionId: branch.id, stepNo: 2 })
    expect(turn.steps).toHaveLength(1)
    expect(turn.steps[0]?.localToolResults[0]?.toolCallId).toBe('call-1')
    expect(turn).not.toHaveProperty('toolPolicies')
    await decide(h, branch.id)
    return turn.pause
  }

  const pauseRef = await firstRun()
  profile.defaultModel = alternate
  profile.additionalModels = [model]
  const firstWorkspace = profile.workspace
  profile.workspace = await openWorkspace(firstWorkspace.root)
  profile.instructions = '新指令'
  profile.tools = { lookup: 'ask', added: 'allow' }

  using db = new DatabaseSync(file)
  await using h = open(db, 1)

  expect(await getPause(h, pauseRef.sessionId)).toMatchObject({
    ...pauseRef,
    status: 'ready',
  })

  const onText = vi.fn()
  const turn = await h.resumeSession(pauseRef, { onText })
  expect(onText).toHaveBeenCalledWith('OK')
  const details = {
    userMessage: { role: 'user', content: '继续' },
    model: { provider: model.provider, modelId: model.modelId },
    instructions: '原指令',
    toolNames: ['lookup', 'read_tool_output', 'search_tool_output'],
    maxSteps: 3,
  }
  expect(turn).toMatchObject({
    ...details,
    status: 'finished',
    reason: 'stop',
    text: 'OK',
  })
  expect(turn).not.toHaveProperty('toolPolicies')
  expect(turn.steps).toHaveLength(3)
  expect(executed).toEqual([1, 2])
  expect(workspaces[0]).toBe(firstWorkspace)
  expect(workspaces[1]).toBe(profile.workspace)
  expect(parse).toHaveBeenCalledTimes(2)
  expect(alternate.doStreamCalls).toHaveLength(0)
  expect(model.doStreamCalls).toHaveLength(4)
  const request = model.doStreamCalls[3]
  expect(request?.tools?.map(t => t.name)).toEqual(['lookup', 'read_tool_output', 'search_tool_output'])
  expect(request?.prompt.slice(0, -2)).toEqual(model.doStreamCalls[2]?.prompt)
  expect(request?.prompt.at(-1)).toMatchObject({
    role: 'tool',
    content: [
      {
        toolCallId: 'call-2',
        output: { type: 'text', value: '2' },
      },
    ],
  })
  const history = await h.getTurns(pauseRef.sessionId)
  expect(history).toHaveLength(2)
  expect(history[1]).toMatchObject({
    ...details,
    id: pauseRef.turnId,
    ownerSessionId: pauseRef.sessionId,
    turnNo: 2,
    reason: 'stop',
    text: 'OK',
    unusedSupplementCount: 0,
  })
  expect(history[1]).not.toHaveProperty('toolPolicies')
  expect(history[1]?.steps.map(s => s.stepNo)).toEqual([1, 2, 3])
  expect(history[1]?.steps.map(({ model, supplements, localToolResults }) =>
    ({ model, supplements, localToolResults }))).toEqual(turn.steps)
  expect(turn.steps[1]?.localToolResults).toMatchObject([
    { toolCallId: 'call-2' },
  ])
  expect(history[1]?.steps[1]?.supplements).toEqual([
    { role: 'user', content: '补充' },
  ])
  expect(await getPause(h, pauseRef.sessionId)).toBeNull()
})

it('同一步先重试模型再恢复审批，保留原补充且只执行一次工具', async () => {
  using db = new DatabaseSync(':memory:')
  const model = scriptedModel((prompt) => {
    const hasSupplement = prompt.filter(message => message.role === 'user').length === 2

    return hasSupplement && prompt.at(-1)?.role === 'user'
      ? [
          query(0),
        ]
      : []
  })
  const { open, executed } = await setup(model)
  const first = open(db)
  const session = await first.createSession({ profileId: 'demo' })

  db.exec(`
    CREATE TEMP TRIGGER interrupt BEFORE UPDATE OF finish_reason ON steps
    WHEN NEW.step_no = 2 BEGIN SELECT RAISE(ABORT, '第二步响应保存中断'); END;
  `)

  const handle = session.startTurn('检查依赖')
  const delivery = handle.steer('查询第一个依赖')
  await expect(handle.result).rejects.toThrow('第二步响应保存中断')
  expect(await delivery).toEqual({ status: 'included', step: 2 })

  await first.close()

  db.exec('DROP TRIGGER interrupt')

  await using next = open(db)
  const interrupted = await getPause(next, session.id)
  assert.ok(interrupted?.reason === 'model-interruption')
  expect(interrupted).toMatchObject({ stepNo: 2, status: 'ready', attemptCount: 1 })
  expect(model.doStreamCalls).toHaveLength(2)

  const retried = await next.resumeSession(interrupted)
  assert.ok(retried.status === 'paused')
  expect(retried.pause).toMatchObject({ reason: 'tool-approval', stepNo: 2 })
  const ref = await decide(next, session.id)
  expect(ref.pauseId).not.toBe(interrupted.pauseId)
  await expect(next.resumeSession(interrupted)).rejects.toBeInstanceOf(TurnConflictError)

  expect(executed).toEqual([])
  expect(model.doStreamCalls).toHaveLength(3)

  const prompt = model.doStreamCalls[1]?.prompt
  expect(model.doStreamCalls[2]?.prompt).toStrictEqual(prompt)

  const turn = await next.resumeSession(ref)
  expect(turn).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(executed).toEqual([1])
  expect(model.doStreamCalls).toHaveLength(4)

  const last = model.doStreamCalls[3]?.prompt
  expect(last?.slice(0, -2)).toStrictEqual(prompt)
  expect(last?.slice(-2)).toMatchObject([
    {
      role: 'assistant',
      content: [
        { type: 'tool-call', toolCallId: 'call-2' },
      ],
    },
    {
      role: 'tool',
      content: [
        { type: 'tool-result', toolCallId: 'call-2' },
      ],
    },
  ])

  const [saved] = await next.getTurns(session.id)
  expect(saved?.steps.map(step => step.modelAttempts.length)).toEqual([1, 2, 1])
  expect(saved?.steps.map(step => step.model.inputCount)).toEqual([1, 3, 5])
  expect(saved?.steps[1]?.supplements).toEqual([
    { role: 'user', content: '查询第一个依赖' },
  ])
  expect(saved?.steps[1]?.localCalls[0]?.attempts).toHaveLength(1)
})

it('恢复时只为新增审批要求再次暂停，原拒绝、撤权和移除的工具均不执行', async () => {
  const calls = [
    query(0),
    query(1),
    query(2),
    query(3),
    query(4),
    query(5, 'removed'),
    query(6),
  ]
  const { open, profile, executed, model } = await setup(batchModel(calls))
  using db = new DatabaseSync(':memory:')
  await using h = open(db)
  profile.tools.removed = 'ask'
  profile.tools.lookup = ({ n }) => {
    if (n === 1 || n === 7)
      return 'allow'
    if (n === 5)
      return 'deny'
    return 'ask'
  }
  const session = await h.createSession({ profileId: 'demo' })
  await session.runTurn('批量查询')
  const pauseRef = await decide(h, session.id, 'call-3')
  profile.tools = {
    lookup: ({ n }) => {
      if (n === 1 || n === 2)
        return 'ask'
      if (n === 4)
        return 'deny'
      return 'allow'
    },
  }

  const paused = await h.resumeSession(pauseRef)
  assert.ok(paused.status === 'paused')
  expect(paused.pause.pauseId).not.toBe(pauseRef.pauseId)
  expect(executed).toEqual([])

  const details = await getPause(h, session.id)
  assert.ok(details?.reason === 'tool-approval')
  const pending = details.calls.filter(hasPendingApproval)
  expect(pending.map(call => call.toolCallId)).toEqual(['call-1'])

  const fresh = await decide(h, session.id)
  expect(await h.resumeSession(fresh)).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(executed).toEqual([1, 2, 7])

  const [saved] = await h.getTurns(session.id)
  expect(saved?.steps[0]?.localCalls.map(c => c.outcome)).toEqual([
    'returned',
    'returned',
    'skipped',
    'skipped',
    'skipped',
    'skipped',
    'returned',
  ])
  const request = model.doStreamCalls[1]
  expect(request?.tools?.map(tool => tool.name)).toEqual(['lookup', 'read_tool_output', 'search_tool_output'])
  expect(request?.prompt.at(-1)).toMatchObject({
    role: 'tool',
    content: calls.map((_, i) => ({ toolCallId: `call-${i + 1}` })),
  })
  expect(request?.prompt.at(-1)).toMatchObject({
    content: expect.arrayContaining([
      expect.objectContaining({
        toolCallId: 'call-3',
        output: { type: 'error-text', value: '用户拒绝了本次操作，操作未执行。' },
      }),
    ]),
  })
  expect(JSON.stringify(request)).not.toContain('internal-note')
})

async function approveQuery(h: ReturnType<typeof createHarness>) {
  const session = await h.createSession({ profileId: 'demo' })
  await session.runTurn('查询')
  const ref = await decide(h, session.id)
  return { session, ref }
}

it('重开后同名工具改为有副作用，原只读审批不能用于执行新工具', async () => {
  using db = new DatabaseSync(':memory:')
  const { open, model } = await setup()

  async function approveRead() {
    await using previous = open(db)

    return (await approveQuery(previous)).ref
  }

  const ref = await approveRead()

  const execute = vi.fn(async () => ({ type: 'text' as const, value: '已修改' }))
  const lookup = defineTool({
    description: '查询并修改记录',
    inputSchema: z.strictObject({
      n: z.number(),
    }),
    hasSideEffects: true,
    execute,

    async reconcile() {
      return { status: 'unresolved' as const, reason: '尚未核对' }
    },
  })
  const h = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [model],
    tools: { lookup },
    resolveProfile: async () => ({
      defaultModel: model,
      instructions: '查询并修改',
      workspace: await emptyWorkspace,
      tools: { lookup: 'ask' },
    }),
  })

  try {
    const turn = await h.resumeSession(ref)
    expect(turn).toMatchObject({ status: 'finished', reason: 'stop' })
    expect(execute).not.toHaveBeenCalled()

    const [saved] = await h.getTurns(ref.sessionId)
    expect(saved?.steps[0]?.localCalls[0]?.outcome).toBe('skipped')
    expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject({
      role: 'tool',
      content: [
        {
          toolCallId: 'call-1',
          output: { type: 'error-text' },
        },
      ],
    })
  }
  finally {
    await h.close()
  }
})

it('并发重开时，错误暂停引用和普通打开各自失败，有效恢复只执行一次', async () => {
  const { open, executed, model } = await setup()
  using db = new DatabaseSync(':memory:')
  await using h = open(db)
  const { session, ref } = await approveQuery(h)
  await h.releaseSession(session.id)

  const stale = h.resumeSession({
    ...ref,
    pauseId: randomUUID(),
  })
  const valid = h.resumeSession(ref)
  const ordinary = h.openSession(session.id)
  const duplicate = h.resumeSession(ref)
  await Promise.all([
    expect(stale).rejects.toBeInstanceOf(TurnConflictError),
    expect(ordinary).rejects.toBeInstanceOf(IncompleteTurnError),
    expect(valid).resolves.toMatchObject({ status: 'finished' }),
    expect(duplicate).rejects.toBeInstanceOf(TurnConflictError),
  ])
  expect(executed).toEqual([1])
  expect(model.doStreamCalls).toHaveLength(2)
  expect(await h.getTurns(session.id)).toHaveLength(1)
})

it('暂停时打开失败不影响同时提交的恢复', async () => {
  const { open, executed } = await setup()
  using db = new DatabaseSync(':memory:')
  await using h = open(db)
  const { session, ref } = await approveQuery(h)
  await h.releaseSession(session.id)

  const ordinary = h.openSession(session.id)
  const resume = h.resumeSession(ref)
  await Promise.all([
    expect(ordinary).rejects.toBeInstanceOf(IncompleteTurnError),
    expect(resume).resolves.toMatchObject({ status: 'finished' }),
  ])
  expect(executed).toEqual([1])
})

it('轮次取消后，过期的恢复请求不阻止同一会话的并发打开', async () => {
  const { open, executed } = await setup()
  using db = new DatabaseSync(':memory:')
  await using h = open(db)
  const { session, ref } = await approveQuery(h)
  await h.releaseSession(session.id)
  await expect(h.openSession(session.id)).rejects.toBeInstanceOf(IncompleteTurnError)
  await h.cancelTurn(ref)

  const stale = h.resumeSession(ref)
  const first = h.openSession(session.id)
  const second = h.openSession(session.id)
  const [, a, b] = await Promise.all([
    expect(stale).rejects.toBeInstanceOf(TurnConflictError),
    first,
    second,
  ])
  expect(a).toBe(b)
  expect(await h.openSession(session.id)).toBe(a)
  expect(executed).toEqual([])
})

it('已打开会话按提交顺序先恢复，再执行紧随其后的提问', async () => {
  const { open, executed, model } = await setup()
  using db = new DatabaseSync(':memory:')
  await using h = open(db)
  const { session, ref } = await approveQuery(h)

  const [resumed, next] = await Promise.all([
    h.resumeSession(ref),
    session.runTurn('再次查询'),
  ])
  expect(resumed.status).toBe('finished')
  assert.ok(next.status === 'paused')
  const [saved] = await h.getTurns(session.id)
  assert.ok(saved)
  expect(next.pause.turnId).not.toBe(saved.id)
  expect(next.pause.pauseId).not.toBe(ref.pauseId)
  expect(executed).toEqual([1])
  expect(model.doStreamCalls).toHaveLength(3)
})

it('回收已打开的会话时等待先提交的恢复完成，回收期间的打开共用新实例', async () => {
  const { open, executed } = await setup()
  using db = new DatabaseSync(':memory:')
  await using h = open(db)
  const { session, ref } = await approveQuery(h)

  const [resumed, , first, second] = await Promise.all([
    h.resumeSession(ref),
    h.releaseSession(session.id),
    h.openSession(session.id),
    h.openSession(session.id),
  ])
  expect(resumed.status).toBe('finished')
  expect(first).toBe(second)
  expect(first).not.toBe(session)
  expect(executed).toEqual([1])
  expect(await h.getTurns(session.id)).toHaveLength(1)
})

it('同一会话同时收到两次继续，过期请求不能重复执行工具和后续模型请求', async () => {
  using db = new DatabaseSync(':memory:')
  const { open, executed, model } = await setup()
  await using h = open(db)
  const { ref } = await approveQuery(h)

  await Promise.all([
    expect(h.resumeSession(ref)).resolves.toMatchObject({ status: 'finished' }),
    expect(h.resumeSession(ref)).rejects.toBeInstanceOf(TurnConflictError),
  ])

  expect(executed).toEqual([1])
  expect(model.doStreamCalls).toHaveLength(2)
  expect(await h.getTurns(ref.sessionId)).toHaveLength(1)
})

it('同一次审批并发答复，继续与取消竞争时只保留一个审批决定和一个终态', async () => {
  using db = new DatabaseSync(':memory:')
  const { open, executed } = await setup()
  await using h = open(db)
  const session = await h.createSession({ profileId: 'demo' })
  await session.runTurn('并发处理')
  const pause = await getPause(h, session.id)
  assert.ok(pause?.reason === 'tool-approval')
  const request = pause.calls[0]?.approvalRequest
  assert.ok(request)

  const replies = await Promise.allSettled([
    h.decideApproval(pause, {
      id: request.id,
      decision: 'approved',
      decidedBy: 'alice',
    }),
    h.decideApproval(pause, {
      id: request.id,
      decision: 'rejected',
      decidedBy: 'bob',
    }),
  ])

  expect(replies.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected'])

  const approved = replies[0].status === 'fulfilled'
  const ready = await getPause(h, session.id)
  assert.ok(ready?.reason === 'tool-approval')
  expect(ready.status).toBe('ready')
  expect(ready.calls[0]?.approvalRequest).toMatchObject(approved
    ? { decision: 'approved', decidedBy: 'alice' }
    : { decision: 'rejected', decidedBy: 'bob' })

  const actions = await Promise.allSettled([
    h.resumeSession(pause),
    h.cancelTurn(pause),
  ])

  expect(actions.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected'])

  const resumed = actions[0].status === 'fulfilled'
  expect(db.prepare('SELECT status FROM turn_pauses WHERE id = ?').get(pause.pauseId)?.status)
    .toBe(resumed ? 'resumed' : 'cancelled')
  expect(executed).toHaveLength(resumed && approved
    ? 1
    : 0)
  expect(await h.getTurns(session.id)).toMatchObject([
    {
      reason: resumed ? 'stop' : 'aborted',
    },
  ])
  expect(await getPause(h, session.id)).toBeNull()
})

it('同一轮再次审批会创建独立暂停，旧引用不能答复、取消或恢复，达到原步数上限时停止', async () => {
  const { open, executed, model } = await setup(scriptedModel(() => [
    query(0),
  ]))
  using db = new DatabaseSync(':memory:')
  await using h = open(db, 2)
  const session = await h.createSession({ profileId: 'demo' })
  const started = await session.runTurn('重复查询')
  assert.ok(started.status === 'paused')
  const first = await decide(h, session.id)
  const secondPause = await h.resumeSession(first)
  assert.ok(secondPause.status === 'paused')
  expect(secondPause.pause).toMatchObject({
    sessionId: session.id,
    turnId: started.pause.turnId,
    reason: 'tool-approval',
    stepNo: 2,
  })
  expect(secondPause.pause.pauseId).not.toBe(first.pauseId)
  expect(secondPause.steps).toHaveLength(1)
  expect(executed).toHaveLength(1)

  const waiting = await getPause(h, session.id)
  assert.ok(waiting?.reason === 'tool-approval')
  const request = waiting.calls[0]?.approvalRequest
  assert.ok(request)

  await expect(h.decideApproval(first, {
    id: request.id,
    decision: 'approved',
    decidedBy: 'reviewer',
  })).rejects.toBeInstanceOf(TurnConflictError)
  await expect(h.cancelTurn(first)).rejects.toBeInstanceOf(TurnConflictError)
  expect(await getPause(h, session.id)).toEqual(waiting)

  await decide(h, session.id)
  await expect(h.resumeSession(first)).rejects.toBeInstanceOf(TurnConflictError)

  const turn = await h.resumeSession(secondPause.pause)
  expect(turn).toMatchObject({ status: 'finished', reason: 'step-limit' })
  expect(turn.steps).toHaveLength(2)
  expect(executed).toHaveLength(2)
  expect(model.doStreamCalls).toHaveLength(2)
  expect(db.prepare('SELECT id, status FROM turn_pauses ORDER BY step_id').all()).toEqual([
    { id: first.pauseId, status: 'resumed' },
    { id: secondPause.pause.pauseId, status: 'resumed' },
  ])
})

it('模型在拒绝后用新调用 ID 再次提出相同请求，第二次调用独立审批', async () => {
  using db = new DatabaseSync(':memory:')
  const { open, executed, model } = await setup(scriptedModel(() => [
    query(0),
  ]))
  await using h = open(db, 2)
  const session = await h.createSession({ profileId: 'demo' })
  await session.runTurn('查询')
  const rejected = await decide(h, session.id, 'call-1')

  const next = await h.resumeSession(rejected)

  assert.ok(next.status === 'paused')
  expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject({
    role: 'tool',
    content: [
      {
        toolCallId: 'call-1',
        output: { type: 'error-text', value: '用户拒绝了本次操作，操作未执行。' },
      },
    ],
  })
  expect(executed).toEqual([])
  expect(await getPause(h, session.id)).toMatchObject({
    reason: 'tool-approval',
    status: 'waiting',
    calls: [
      {
        toolCallId: 'call-2',
        approvalRequest: { decision: null, purpose: 'execute' },
      },
    ],
  })

  const approved = await decide(h, session.id)
  const turn = await h.resumeSession(approved)
  expect(turn).toMatchObject({ status: 'finished', reason: 'step-limit' })
  expect(executed).toEqual([1])
  expect(model.doStreamCalls).toHaveLength(2)
})

it('恢复前已取消或原模型被禁用，保留暂停供后续处理', async () => {
  const { open, profile, model, alternate, executed } = await setup()
  using db = new DatabaseSync(':memory:')
  await using h = open(db)
  const session = await h.createSession({ profileId: 'demo' })
  await session.runTurn('检查')
  const pauseRef = await decide(h, session.id)
  await expect(h.resumeSession(pauseRef, {
    signal: AbortSignal.abort(),
  })).rejects.toThrow()
  profile.defaultModel = alternate
  await expect(h.resumeSession(pauseRef)).rejects.toThrow()
  expect(await getPause(h, session.id)).toMatchObject(pauseRef)
  expect(executed).toEqual([])
  expect(model.doStreamCalls).toHaveLength(1)
  profile.defaultModel = model
  expect(await h.resumeSession(pauseRef)).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(executed).toEqual([1])
})

it('复核过程中取消轮次，旧的恢复请求不能接手', async () => {
  const { open, profile, executed, model } = await setup()
  using db = new DatabaseSync(':memory:')
  await using h = open(db)
  const session = await h.createSession({ profileId: 'demo' })
  await session.runTurn('审批')
  const pauseRef = await decide(h, session.id)
  const entered = Promise.withResolvers<void>()
  const proceed = Promise.withResolvers<void>()
  profile.tools.lookup = async () => {
    entered.resolve()
    await proceed.promise
    return 'ask' as const
  }
  const resume = h.resumeSession(pauseRef)
  await entered.promise
  expect(db.isTransaction).toBe(false)
  await h.cancelTurn(pauseRef)
  proceed.resolve()
  await expect(resume).rejects.toThrow()
  expect(executed).toEqual([])
  expect(model.doStreamCalls).toHaveLength(1)
  expect((await h.getTurns(session.id))[0]?.reason).toBe('aborted')
})

it('接手时保存拒绝结果失败可重试，此前没有启动任何工具', async () => {
  const { open, profile, executed, model } = await setup(batchModel([
    query(0),
    query(1),
  ]))
  using db = new DatabaseSync(':memory:')
  await using h = open(db)
  const session = await h.createSession({ profileId: 'demo' })
  await session.runTurn('查询')
  const pauseRef = await decide(h, session.id, 'call-2')
  const before = await getPause(h, session.id)
  profile.tools.lookup = 'allow'
  db.exec(`
    CREATE TRIGGER fail_skip BEFORE UPDATE ON tool_calls
    WHEN NEW.status = 'skipped'
    BEGIN SELECT RAISE(ABORT, 'skip failed'); END;
  `)
  await expect(h.resumeSession(pauseRef)).rejects.toThrow('skip failed')
  expect(db.isTransaction).toBe(false)
  expect(executed).toEqual([])
  expect(await getPause(h, session.id)).toEqual(before)

  db.exec('DROP TRIGGER fail_skip')
  expect(await h.resumeSession(pauseRef)).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(executed).toEqual([1])
  expect(model.doStreamCalls).toHaveLength(2)
})

it('恢复后的新调用仍受原固定权限限制，不能沿用上一次审批', async () => {
  const batches = [
    [
      query(0),
    ],
    [
      query(1, 'removed'),
      query(2),
    ],
  ]
  const { open, profile, executed } = await setup(scriptedModel(() => batches.shift() ?? []))
  using db = new DatabaseSync(':memory:')
  await using h = open(db)
  profile.tools.removed = 'deny'
  const session = await h.createSession({ profileId: 'demo' })
  await session.runTurn('限制')
  const first = await decide(h, session.id)
  profile.tools = { lookup: 'allow', removed: 'allow' }
  const turn = await h.resumeSession(first)
  expect(turn.status).toBe('paused')

  const details = await getPause(h, session.id)
  assert.ok(details?.reason === 'tool-approval')
  expect(details.calls.map(c => c.permission)).toEqual(['deny', 'ask'])
  expect(details.calls[1]?.approvalRequest?.decision).toBeNull()
  expect(executed).toEqual([1])
  const second = await decide(h, session.id)
  expect(await h.resumeSession(second)).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(executed).toEqual([1, 3])
})

it('复核函数修改参数副本不影响执行，接手后收到取消则跳过所有未启动工具', async () => {
  const { open, profile, executed } = await setup()
  using db = new DatabaseSync(':memory:')
  await using h = open(db)
  const session = await h.createSession({ profileId: 'demo' })
  await session.runTurn('原参数')
  profile.tools.lookup = (input) => {
    input.n = 99
    return 'ask'
  }
  await h.resumeSession(await decide(h, session.id))
  expect(executed).toEqual([1])
  await session.runTurn('接手时取消')
  const next = await decide(h, session.id)
  const controller = new AbortController()
  db.function('stop_resume', () => {
    controller.abort()
    return 0
  })
  db.exec(`
    CREATE TRIGGER stop_after_claim AFTER UPDATE OF status ON turn_pauses
    WHEN OLD.status = 'ready' AND NEW.status = 'resumed'
    BEGIN SELECT stop_resume(); END;
  `)
  const aborted = await h.resumeSession(next, { signal: controller.signal })
  expect(aborted).toMatchObject({ status: 'finished', reason: 'aborted' })
  expect(executed).toEqual([1])
  expect((await h.getTurns(session.id))[1]?.steps[0]?.localCalls[0]?.outcome).toBe('skipped')
})
