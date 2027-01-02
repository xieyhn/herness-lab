import type { Session, Turn } from '../src/agent/session.ts'
import { randomUUID } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, expect, it, vi } from 'vitest'
import z from 'zod'
import { hasPendingApproval } from '../src/agent/approvals.ts'
import { defineTool } from '../src/agent/tool-catalog.ts'
import { createHarness } from '../src/harness.ts'
import { createSqliteSessionCatalog } from '../src/storage/sqlite-catalog.ts'
import { scriptedModel } from './model.ts'
import { getPause } from './pause.ts'
import { emptyWorkspace } from './test-workspace.ts'

const padding = 'x'.repeat(6000)
const detail = '失败原因是连接中断'

function reports() {
  const execute = vi.fn(async () => ({
    type: 'text' as const,
    value: padding + detail + padding,
  }))
  const report = defineTool({
    description: '生成测试报告',
    inputSchema: z.strictObject({
      refresh: z.boolean().optional(),
    }),
    hasSideEffects: false,
    execute,
  })

  const batches: { toolName: string, input: object }[][] = []
  const model = scriptedModel(prompt => prompt.at(-1)?.role === 'user'
    ? batches.shift() ?? []
    : [])

  function open(db: DatabaseSync, maxToolOutputChars = 8000) {
    const h = createHarness({
      sessionCatalog: createSqliteSessionCatalog(db),
      models: [model],
      tools: { report },
      maxToolOutputChars,
      async resolveProfile() {
        return {
          defaultModel: model,
          workspace: await emptyWorkspace,
          instructions: '检查报告',
          tools: {
            report: ({ refresh }) => refresh ? 'ask' : 'allow',
          },
        }
      },
    })

    return { ...h, [Symbol.asyncDispose]: h.close }
  }

  async function generate(session: Session) {
    batches.push([
      { toolName: 'report', input: {} },
    ])
    const turn = await session.runTurn('生成报告')
    const output = turn.steps[0]?.localToolResults[0]?.output
    assert.ok(output?.type === 'json')
    const { resultId, preview } = z.object({
      resultId: z.string(),
      truncated: z.literal(true),
      preview: z.string(),
    }).parse(output.value)
    expect(preview).not.toContain(detail)
    return { resultId, output }
  }

  function queries(resultId: string, readLimit: number) {
    return [
      {
        toolName: 'read_tool_output',
        input: { resultId, offset: padding.length, limit: readLimit },
      },
      {
        toolName: 'search_tool_output',
        input: { resultId, query: '失败' },
      },
    ]
  }

  function query(session: Session, resultId: string): Promise<Turn> {
    batches.push(queries(resultId, detail.length))
    return session.runTurn('读取并搜索已有报告')
  }

  function queryAndRefresh(session: Session, resultId: string, readLimit = detail.length): Promise<Turn> {
    batches.push([
      ...queries(resultId, readLimit),
      {
        toolName: 'report',
        input: { refresh: true },
      },
    ])
    return session.runTurn('读取并搜索已有报告，同时生成新报告')
  }

  return {
    open,
    model,
    execute,
    generate,
    query,
    queryAndRefresh,
  }
}

function outputs(turn: Turn) {
  expect(turn).toMatchObject({ status: 'finished', reason: 'stop' })
  return turn.steps[0]?.localToolResults.map(part => part.output)
}

const page = {
  type: 'json',
  value: { text: detail },
}
const match = {
  type: 'json',
  value: {
    matches: [
      { offset: padding.length },
    ],
  },
}

it('分支继承分支点前的完整报告，分叉后的新报告和同 Profile 的无关会话相互隔离', async () => {
  using db = new DatabaseSync(':memory:')
  const { open, generate, query, execute } = reports()
  await using h = open(db)
  const source = await h.createSession({ profileId: 'project' })
  const first = await generate(source)
  const later = await generate(source)
  const [forkPoint] = await h.getTurns(source.id)
  assert.ok(forkPoint)
  const fork = await h.forkSession(source.id, forkPoint.id)
  const own = await generate(fork)
  const other = await h.createSession({ profileId: 'project' })

  expect(outputs(await query(fork, first.resultId))).toMatchObject([page, match])
  const missing = outputs(await query(other, randomUUID()))
  expect(missing).toMatchObject([
    { type: 'error-text' },
    { type: 'error-text' },
  ])
  expect(outputs(await query(other, first.resultId))).toEqual(missing)
  expect(outputs(await query(fork, later.resultId))).toEqual(missing)
  expect(outputs(await query(source, own.resultId))).toEqual(missing)

  expect(execute).toHaveBeenCalledTimes(3)
  expect(db.prepare('SELECT id FROM tool_outputs').all()).toHaveLength(3)
})

it.each(['read_tool_output', 'search_tool_output'])('两个查询工具都不能查询 %s 的历史结果', async (producer) => {
  using db = new DatabaseSync(':memory:')
  const { open, generate, query, model, execute } = reports()
  await using h = open(db)
  const session = await h.createSession({ profileId: 'project' })
  const { resultId } = await generate(session)
  const first = await query(session, resultId)
  expect(outputs(first)).toMatchObject([page, match])
  const previous = first.steps[0]?.localToolResults.find(item => item.toolName === producer)
  assert.ok(previous)
  expect(db.prepare('SELECT id FROM tool_outputs').all()).toEqual([
    { id: resultId },
  ])

  // 模拟历史库中误存了一份查询页。即使结果 ID 有效，也必须根据产生它的调用拒绝访问。
  const pageId = randomUUID()
  const insert = db.prepare(`
    INSERT INTO tool_outputs (id, step_id, call_id, format, content, total_chars)
    SELECT ?, c.step_id, c.call_id, o.format, o.content, o.total_chars
    FROM tool_calls c
    JOIN tool_outputs o ON o.id = ?
    WHERE c.tool_name = ? AND c.call_id = ?
  `)
  expect(insert.run(pageId, resultId, producer, previous.toolCallId).changes).toBe(1)

  const rejection = {
    type: 'error-text',
    value: expect.stringMatching(/read_tool_output.*search_tool_output.*不能.*原始 resultId/u),
  }
  for (const id of [previous.toolCallId, pageId]) {
    const denied = await query(session, id)
    expect(outputs(denied)).toMatchObject([rejection, rejection])
    const saved = (await h.getTurns(session.id)).at(-1)
    expect(saved?.steps[0]?.localCalls).toMatchObject([
      { toolName: 'read_tool_output', outcome: 'skipped', attempts: [] },
      { toolName: 'search_tool_output', outcome: 'skipped', attempts: [] },
    ])
    expect(model.doStreamCalls.at(-1)?.prompt.at(-1)).toMatchObject({
      role: 'tool',
      content: [
        { output: rejection },
        { output: rejection },
      ],
    })
  }

  expect(outputs(await query(session, resultId))).toMatchObject([page, match])
  expect(execute).toHaveBeenCalledTimes(1)
  expect(db.prepare('SELECT id FROM tool_approvals').all()).toEqual([])
  expect(db.prepare('SELECT id FROM tool_outputs').all()).toHaveLength(2)
})

it('重开文件库并放宽预览限制后，继续使用原预览和原结果 ID 查询，生成工具只执行一次', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'output-history-'))
  const file = join(root.path, 'session.sqlite')
  const { open, generate, query, execute, model } = reports()

  async function firstRun() {
    using db = new DatabaseSync(file)
    await using h = open(db)
    const session = await h.createSession({ profileId: 'project' })
    const report = await generate(session)
    return { sessionId: session.id, report }
  }

  const { sessionId, report } = await firstRun()
  using db = new DatabaseSync(file)
  await using h = open(db, 16000)
  const session = await h.openSession(sessionId)
  const [saved] = await h.getTurns(sessionId)
  expect(saved?.steps[0]?.localToolResults[0]?.output).toEqual(report.output)
  expect(JSON.stringify(saved)).not.toContain(detail)

  expect(outputs(await query(session, report.resultId))).toMatchObject([page, match])
  const prompt = model.doStreamCalls.at(-2)?.prompt
  expect(prompt?.find(message => message.role === 'tool')).toMatchObject({
    content: [
      { output: report.output },
    ],
  })
  expect(JSON.stringify(prompt)).not.toContain(detail)
  expect(execute).toHaveBeenCalledTimes(1)
  expect(db.prepare('SELECT id FROM tool_outputs').all()).toEqual([
    { id: report.resultId },
  ])
})

it('同一步只有刷新报告需要审批，拒绝刷新后模型仍收到已有报告的读取和搜索结果', async () => {
  using db = new DatabaseSync(':memory:')
  const { open, generate, queryAndRefresh, model, execute } = reports()
  await using h = open(db)
  const session = await h.createSession({ profileId: 'project' })
  const { resultId } = await generate(session)

  expect(await queryAndRefresh(session, resultId)).toMatchObject({ status: 'paused' })
  const pause = await getPause(h, session.id)
  assert.ok(pause?.reason === 'tool-approval')
  expect(pause.calls).toMatchObject([
    { toolName: 'read_tool_output', permission: 'allow', approvalRequest: null },
    { toolName: 'search_tool_output', permission: 'allow', approvalRequest: null },
    { toolName: 'report', permission: 'ask' },
  ])
  const approval = pause.calls.find(hasPendingApproval)?.approvalRequest
  assert.ok(approval?.purpose === 'execute')
  await h.decideApproval(pause, {
    id: approval.id,
    decision: 'rejected',
    decidedBy: 'reviewer',
  })

  const turn = await h.resumeSession(pause)
  const rejected = {
    type: 'error-text',
    value: expect.stringContaining('用户拒绝'),
  }
  expect(outputs(turn)).toMatchObject([page, match, rejected])
  expect(model.doStreamCalls.at(-1)?.prompt.at(-1)).toMatchObject({
    role: 'tool',
    content: [
      { output: page },
      { output: match },
      { output: rejected },
    ],
  })
  expect(execute).toHaveBeenCalledTimes(1)
  const saved = (await h.getTurns(session.id)).at(-1)
  const returned = {
    outcome: 'returned',
    attempts: [
      { status: 'returned' },
    ],
  }
  expect(saved?.steps[0]?.localCalls).toMatchObject([
    returned,
    returned,
    { outcome: 'skipped', attempts: [] },
  ])
})

it('批准刷新后重启收紧预算，跳过超限的读取，搜索和刷新继续执行', async () => {
  using db = new DatabaseSync(':memory:')
  const { open, generate, queryAndRefresh, execute } = reports()
  const original = open(db)
  const session = await original.createSession({ profileId: 'project' })
  const { resultId } = await generate(session)
  await queryAndRefresh(session, resultId, 4000)
  const pause = await getPause(original, session.id)
  assert.ok(pause?.reason === 'tool-approval')
  const approval = pause.calls.find(hasPendingApproval)?.approvalRequest
  assert.ok(approval)
  await original.decideApproval(pause, {
    id: approval.id,
    decision: 'approved',
    decidedBy: 'reviewer',
  })
  await original.close()

  await using h = open(db, 512)
  const turn = await h.resumeSession(pause)
  expect(outputs(turn)).toMatchObject([
    {
      type: 'error-text',
      value: expect.stringContaining('limit'),
    },
    match,
    {
      type: 'json',
      value: { truncated: true },
    },
  ])
  const saved = (await h.getTurns(session.id)).at(-1)
  expect(saved?.steps[0]?.localCalls[0]).toMatchObject({ outcome: 'skipped', attempts: [] })
  expect(execute).toHaveBeenCalledTimes(2)
  expect(db.prepare('SELECT id FROM tool_outputs').all()).toHaveLength(2)
})

it('恢复和新轮次都忽略宿主同名工具、固定权限和动态权限回调', async () => {
  using db = new DatabaseSync(':memory:')
  const { open, generate, query, queryAndRefresh, model } = reports()
  const original = open(db)
  const source = await original.createSession({ profileId: 'project' })
  const { resultId } = await generate(source)
  await queryAndRefresh(source, resultId)
  const pause = await getPause(original, source.id)
  assert.ok(pause?.reason === 'tool-approval')
  const approval = pause.calls.find(hasPendingApproval)?.approvalRequest
  assert.ok(approval)
  await original.decideApproval(pause, {
    id: approval.id,
    decision: 'rejected',
    decidedBy: 'reviewer',
  })
  await original.close()

  const decide = vi.fn(() => 'ask' as const)
  const execute = vi.fn(async () => ({ type: 'text' as const, value: '宿主结果' }))
  const hostTool = defineTool({
    description: '同名业务工具',
    inputSchema: z.strictObject({}),
    hasSideEffects: true,
    execute,
  })
  const h = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [model],
    tools: { read_tool_output: hostTool, search_tool_output: hostTool },
    async resolveProfile() {
      return {
        defaultModel: model,
        workspace: await emptyWorkspace,
        instructions: '查看历史报告',
        tools: { read_tool_output: 'deny', search_tool_output: decide },
      }
    },
  })

  try {
    const resumed = await h.resumeSession(pause)
    expect(outputs(resumed)).toMatchObject([
      page,
      match,
      { type: 'error-text' },
    ])
    const session = await h.openSession(source.id)
    const turn = await query(session, resultId)
    expect(outputs(turn)).toMatchObject([page, match])
    expect(turn.toolNames).toEqual(['read_tool_output', 'search_tool_output'])
    expect(decide).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    expect(db.prepare('SELECT id FROM tool_approvals').all()).toEqual([
      { id: approval.id },
    ])
  }
  finally {
    await h.close()
  }
})

it('宿主不再提供任何业务工具时，模型仍可使用两个内置工具查询本会话已保存的原文', async () => {
  using db = new DatabaseSync(':memory:')
  const { open, generate, query, model, execute } = reports()
  const original = open(db)
  const source = await original.createSession({ profileId: 'project' })
  const { resultId } = await generate(source)
  await original.close()

  const h = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [model],
    tools: {},
    async resolveProfile() {
      return {
        defaultModel: model,
        workspace: await emptyWorkspace,
        instructions: '查看历史报告',
        tools: {},
      }
    },
  })

  try {
    const session = await h.openSession(source.id)
    const turn = await query(session, resultId)
    expect(outputs(turn)).toMatchObject([page, match])
    const tools = model.doStreamCalls.at(-2)?.tools?.map(tool => tool.name)
    expect(tools).toEqual(['read_tool_output', 'search_tool_output'])
    const saved = (await h.getTurns(session.id)).at(-1)
    expect(saved?.toolNames).toEqual(tools)
    expect(execute).toHaveBeenCalledTimes(1)
  }
  finally {
    await h.close()
  }
})
