import type { PausedTurnRef } from '../src/agent/approvals.ts'
import type { ToolContext, ToolInputs } from '../src/agent/tool-catalog.ts'
import type { Profile } from '../src/harness.ts'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { MockLanguageModelV4 } from 'ai/test'
import { assert, expect, it, vi } from 'vitest'
import z from 'zod'
import { IncompleteTurnError, TurnConflictError } from '../src/agent/store.ts'
import { defineTool } from '../src/agent/tool-catalog.ts'
import { createHarness } from '../src/harness.ts'
import { createSqliteSessionCatalog } from '../src/storage/sqlite-catalog.ts'
import { batchModel, scriptedModel, toolModel } from './model.ts'

function query(n: number, toolName = 'lookup') {
  return {
    toolName,
    input: { n },
  }
}

function setup(model = toolModel('lookup', { n: 0 })) {
  const parse = vi.fn((n: number) => n + 1)
  const executed: string[] = []
  const tool = defineTool({
    description: '查询编号',
    inputSchema: z.strictObject({
      n: z.number().transform(parse),
    }),
    async execute({ n }, { resource }: ToolContext<string>) {
      const value = `${resource}-${n}`
      executed.push(value)
      return { type: 'text', value }
    },
  })
  const tools = { lookup: tool, removed: tool, added: tool }
  const alternate = new MockLanguageModelV4({ modelId: 'alternate' })
  const profile: Profile<ToolInputs<typeof tools>, string> = {
    instructions: '原指令',
    defaultModel: model,
    resource: '原资源',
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
    parse,
    profile,
    open,
  }
}

async function decide(h: ReturnType<typeof createHarness>, sessionId: string, reject?: string): Promise<PausedTurnRef> {
  const details = await h.getStepApprovalDetails(sessionId)
  assert.ok(details)
  for (const { approvalRequest, toolCallId } of details.calls) {
    if (approvalRequest?.decision !== null)
      continue
    await h.decideApproval(sessionId, {
      id: approvalRequest.id,
      decision: toolCallId === reject
        ? 'rejected'
        : 'approved',
      decidedBy: 'reviewer',
      comment: 'internal-note',
    })
  }
  return { sessionId, turnId: details.turnId, stepNo: details.stepNo }
}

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
  const { open, profile, alternate, executed, parse } = setup(model)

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
  profile.resource = '最新资源'
  profile.instructions = '新指令'
  profile.tools = { lookup: 'ask', added: 'allow' }

  using db = new DatabaseSync(file)
  await using h = open(db, 1)
  const onText = vi.fn()
  const turn = await h.resumeTurn(pauseRef, { onText })
  expect(onText).toHaveBeenCalledWith('OK')
  const details = {
    userMessage: { role: 'user', content: '继续' },
    model: { provider: model.provider, modelId: model.modelId },
    instructions: '原指令',
    toolNames: ['lookup'],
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
  expect(executed).toEqual(['原资源-1', '最新资源-2'])
  expect(parse).toHaveBeenCalledTimes(2)
  expect(alternate.doStreamCalls).toHaveLength(0)
  expect(model.doStreamCalls).toHaveLength(4)
  const request = model.doStreamCalls[3]
  expect(request?.tools?.map(t => t.name)).toEqual(['lookup'])
  expect(request?.prompt.slice(0, -2)).toEqual(model.doStreamCalls[2]?.prompt)
  expect(request?.prompt.at(-1)).toMatchObject({
    role: 'tool',
    content: [
      {
        toolCallId: 'call-2',
        output: { type: 'text', value: '最新资源-2' },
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
  expect(await h.getStepApprovalDetails(pauseRef.sessionId)).toBeNull()
})

it('恢复时逐次复核，拒绝、撤权、改为需要审批和移除的工具均不执行', async () => {
  const calls = [
    query(0),
    query(1),
    query(2),
    query(3),
    query(4),
    query(5, 'removed'),
    query(6),
  ]
  const { open, profile, executed, model } = setup(batchModel(calls))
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

  expect(await h.resumeTurn(pauseRef)).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(executed).toEqual(['原资源-2', '原资源-7'])
  const [saved] = await h.getTurns(session.id)
  expect(saved?.steps[0]?.localCalls.map(c => c.outcome)).toEqual([
    'skipped',
    'returned',
    'skipped',
    'skipped',
    'skipped',
    'skipped',
    'returned',
  ])
  const request = model.doStreamCalls[1]
  expect(request?.tools?.map(tool => tool.name)).toEqual(['lookup'])
  expect(request?.prompt.at(-1)).toMatchObject({
    role: 'tool',
    content: calls.map((_, i) => ({ toolCallId: `call-${i + 1}` })),
  })
  expect(JSON.stringify(request)).not.toContain('internal-note')
})

async function approveQuery(h: ReturnType<typeof createHarness>) {
  const session = await h.createSession({ profileId: 'demo' })
  await session.runTurn('查询')
  const ref = await decide(h, session.id)
  return { session, ref }
}

it('并发重开时，旧步骤和普通打开各自失败，有效恢复只执行一次', async () => {
  const { open, executed, model } = setup()
  using db = new DatabaseSync(':memory:')
  await using h = open(db)
  const { session, ref } = await approveQuery(h)
  await h.releaseSession(session.id)

  const stale = h.resumeTurn({ ...ref, stepNo: ref.stepNo + 1 })
  const valid = h.resumeTurn(ref)
  const ordinary = h.openSession(session.id)
  const duplicate = h.resumeTurn(ref)
  await Promise.all([
    expect(stale).rejects.toBeInstanceOf(TurnConflictError),
    expect(ordinary).rejects.toBeInstanceOf(IncompleteTurnError),
    expect(valid).resolves.toMatchObject({ status: 'finished' }),
    expect(duplicate).rejects.toBeInstanceOf(TurnConflictError),
  ])
  expect(executed).toEqual(['原资源-1'])
  expect(model.doStreamCalls).toHaveLength(2)
  expect(await h.getTurns(session.id)).toHaveLength(1)
})

it('暂停时打开失败不影响同时提交的恢复', async () => {
  const { open, executed } = setup()
  using db = new DatabaseSync(':memory:')
  await using h = open(db)
  const { session, ref } = await approveQuery(h)
  await h.releaseSession(session.id)

  const ordinary = h.openSession(session.id)
  const resume = h.resumeTurn(ref)
  await Promise.all([
    expect(ordinary).rejects.toBeInstanceOf(IncompleteTurnError),
    expect(resume).resolves.toMatchObject({ status: 'finished' }),
  ])
  expect(executed).toEqual(['原资源-1'])
})

it('轮次取消后，过期的恢复请求不阻止同一会话的并发打开', async () => {
  const { open, executed } = setup()
  using db = new DatabaseSync(':memory:')
  await using h = open(db)
  const { session, ref } = await approveQuery(h)
  await h.releaseSession(session.id)
  await expect(h.openSession(session.id)).rejects.toBeInstanceOf(IncompleteTurnError)
  await h.cancelTurn(ref)

  const stale = h.resumeTurn(ref)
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
  const { open, executed, model } = setup()
  using db = new DatabaseSync(':memory:')
  await using h = open(db)
  const { session, ref } = await approveQuery(h)

  const [resumed, next] = await Promise.all([
    h.resumeTurn(ref),
    session.runTurn('再次查询'),
  ])
  expect(resumed.status).toBe('finished')
  assert.ok(next.status === 'paused')
  expect(next.pause.turnId).not.toBe(ref.turnId)
  expect(executed).toEqual(['原资源-1'])
  expect(model.doStreamCalls).toHaveLength(3)
})

it('回收已打开的会话时等待先提交的恢复完成，回收期间的打开共用新实例', async () => {
  const { open, executed } = setup()
  using db = new DatabaseSync(':memory:')
  await using h = open(db)
  const { session, ref } = await approveQuery(h)

  const [resumed, , first, second] = await Promise.all([
    h.resumeTurn(ref),
    h.releaseSession(session.id),
    h.openSession(session.id),
    h.openSession(session.id),
  ])
  expect(resumed.status).toBe('finished')
  expect(first).toBe(second)
  expect(first).not.toBe(session)
  expect(executed).toEqual(['原资源-1'])
  expect(await h.getTurns(session.id)).toHaveLength(1)
})

it('两个连接同时恢复同一步，只执行一次工具和一次后续模型请求', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'claim-'))
  const file = join(root.path, 'session.sqlite')
  const { open, executed, model } = setup()
  using db1 = new DatabaseSync(file)
  using db2 = new DatabaseSync(file)
  await using a = open(db1)
  await using b = open(db2)
  const session = await a.createSession({ profileId: 'demo' })
  await session.runTurn('并发')
  const pauseRef = await decide(a, session.id)
  const results = await Promise.allSettled([
    a.resumeTurn(pauseRef),
    b.resumeTurn(pauseRef),
  ])
  expect(results.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected'])
  expect(executed).toEqual(['原资源-1'])
  expect(model.doStreamCalls).toHaveLength(2)
  expect(await b.getTurns(session.id)).toHaveLength(1)
})

it('同一轮再次暂停后，旧步骤不能恢复新请求，达到原步数上限时停止', async () => {
  const { open, executed, model } = setup(scriptedModel(() => [
    query(0),
  ]))
  using db = new DatabaseSync(':memory:')
  await using h = open(db, 2)
  const session = await h.createSession({ profileId: 'demo' })
  await session.runTurn('重复查询')
  const first = await decide(h, session.id)
  const secondPause = await h.resumeTurn(first)
  assert.ok(secondPause.status === 'paused')
  expect(secondPause.pause).toEqual({ ...first, type: 'tool-approval', stepNo: 2 })
  expect(secondPause.steps).toHaveLength(1)
  expect(executed).toHaveLength(1)
  await decide(h, session.id)
  await expect(h.resumeTurn(first)).rejects.toThrow()
  const turn = await h.resumeTurn(secondPause.pause)
  expect(turn).toMatchObject({ status: 'finished', reason: 'step-limit' })
  expect(turn.steps).toHaveLength(2)
  expect(executed).toHaveLength(2)
  expect(model.doStreamCalls).toHaveLength(2)
})

it('恢复前已取消或原模型被禁用，保留暂停供后续处理', async () => {
  const { open, profile, model, alternate, executed } = setup()
  using db = new DatabaseSync(':memory:')
  await using h = open(db)
  const session = await h.createSession({ profileId: 'demo' })
  await session.runTurn('检查')
  const pauseRef = await decide(h, session.id)
  await expect(h.resumeTurn(pauseRef, {
    signal: AbortSignal.abort(),
  })).rejects.toThrow()
  profile.defaultModel = alternate
  await expect(h.resumeTurn(pauseRef)).rejects.toThrow()
  expect(await h.getStepApprovalDetails(session.id)).toMatchObject(pauseRef)
  expect(executed).toEqual([])
  expect(model.doStreamCalls).toHaveLength(1)
  profile.defaultModel = model
  expect(await h.resumeTurn(pauseRef)).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(executed).toEqual(['原资源-1'])
})

it('复核过程中取消轮次，旧的恢复请求不能接手', async () => {
  const { open, profile, executed, model } = setup()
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
  const resume = h.resumeTurn(pauseRef)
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
  const { open, profile, executed, model } = setup(batchModel([
    query(0),
    query(1),
  ]))
  using db = new DatabaseSync(':memory:')
  await using h = open(db)
  const session = await h.createSession({ profileId: 'demo' })
  await session.runTurn('查询')
  const pauseRef = await decide(h, session.id, 'call-2')
  const before = await h.getStepApprovalDetails(session.id)
  profile.tools.lookup = 'allow'
  db.exec(`
    CREATE TRIGGER fail_skip BEFORE UPDATE ON tool_calls
    WHEN NEW.status = 'skipped'
    BEGIN SELECT RAISE(ABORT, 'skip failed'); END;
  `)
  await expect(h.resumeTurn(pauseRef)).rejects.toThrow('skip failed')
  expect(db.isTransaction).toBe(false)
  expect(executed).toEqual([])
  expect(await h.getStepApprovalDetails(session.id)).toEqual(before)
  db.exec('DROP TRIGGER fail_skip')
  expect(await h.resumeTurn(pauseRef)).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(executed).toEqual(['原资源-1'])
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
  const { open, profile, executed } = setup(scriptedModel(() => batches.shift() ?? []))
  using db = new DatabaseSync(':memory:')
  await using h = open(db)
  profile.tools.removed = 'deny'
  const session = await h.createSession({ profileId: 'demo' })
  await session.runTurn('限制')
  const first = await decide(h, session.id)
  profile.tools = { lookup: 'allow', removed: 'allow' }
  const turn = await h.resumeTurn(first)
  expect(turn.status).toBe('paused')
  const details = await h.getStepApprovalDetails(session.id)
  expect(details?.calls.map(c => c.permission)).toEqual(['deny', 'ask'])
  expect(details?.calls[1]?.approvalRequest?.decision).toBeNull()
  expect(executed).toEqual(['原资源-1'])
  const second = await decide(h, session.id)
  expect(await h.resumeTurn(second)).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(executed).toEqual(['原资源-1', '原资源-3'])
})

it('复核函数修改参数副本不影响执行，接手后收到取消则跳过所有未启动工具', async () => {
  const { open, profile, executed } = setup()
  using db = new DatabaseSync(':memory:')
  await using h = open(db)
  const session = await h.createSession({ profileId: 'demo' })
  await session.runTurn('原参数')
  profile.tools.lookup = (input) => {
    input.n = 99
    return 'ask'
  }
  await h.resumeTurn(await decide(h, session.id))
  expect(executed).toEqual(['原资源-1'])
  await session.runTurn('接手时取消')
  const next = await decide(h, session.id)
  const controller = new AbortController()
  db.function('stop_resume', () => {
    controller.abort()
    return 0
  })
  db.exec(`
    CREATE TRIGGER stop_after_claim AFTER UPDATE OF pause_reason ON steps
    WHEN OLD.pause_reason IS NOT NULL AND NEW.pause_reason IS NULL
    BEGIN SELECT stop_resume(); END;
  `)
  const aborted = await h.resumeTurn(next, { signal: controller.signal })
  expect(aborted).toMatchObject({ status: 'finished', reason: 'aborted' })
  expect(executed).toEqual(['原资源-1'])
  expect((await h.getTurns(session.id))[1]?.steps[0]?.localCalls[0]?.outcome).toBe('skipped')
})
