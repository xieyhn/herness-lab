import type { ToolApprovalPause, ToolInterruptionPause } from '../src/agent/pauses.ts'
import type { ToolCallReconciliationOutcome } from '../src/agent/reconciliation.ts'
import type { ToolOutput, ToolPreparation } from '../src/agent/tool-catalog.ts'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { MockLanguageModelV4 } from 'ai/test'
import { assert, expect, it, vi } from 'vitest'
import z from 'zod'
import { TurnConflictError } from '../src/agent/store.ts'
import { defineTool } from '../src/agent/tool-catalog.ts'
import { createHarness } from '../src/harness.ts'
import { createSqliteSessionCatalog } from '../src/storage/sqlite-catalog.ts'
import { fileTools } from '../src/tools/files.ts'
import { openWorkspace } from '../src/workspace/workspace.ts'
import { batchModel, scriptedModel, toolModel } from './model.ts'
import { getPause } from './pause.ts'
import { emptyWorkspace } from './test-workspace.ts'

it.each(['create_file', 'edit_file'])('%s 在文件发布后进程退出，跨两次重启核对再继续，不再写入', async (toolName) => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'resume-file-'))
  const base = join(root.path, 'workspace')
  const path = join(base, 'answer.ts')
  mkdirSync(base)
  if (toolName === 'edit_file')
    writeFileSync(path, 'export const answer = 1\n')

  const child = spawnSync(process.execPath, [
    '--import',
    'tsx/esm',
    join(import.meta.dirname, 'interrupt-file.ts'),
    root.path,
    toolName,
  ], { encoding: 'utf8', timeout: 12_000 })

  expect(child.status, child.stderr).toBe(71)

  const expected = 'export const answer = 42\n'
  expect(readFileSync(path, 'utf8')).toBe(expected)

  const file = join(root.path, 'history.sqlite')
  const workspace = await openWorkspace(base)
  const create = vi.spyOn(workspace, 'applyCreate')
  const edit = vi.spyOn(workspace, 'applyEdit')
  const checkCreate = vi.spyOn(workspace, 'matchesCreate')
  const checkEdit = vi.spyOn(workspace, 'matchesEdit')
  const model = scriptedModel(() => [])

  function reopen(db: DatabaseSync) {
    const h = createHarness({
      sessionCatalog: createSqliteSessionCatalog(db),
      models: [model],
      tools: fileTools,

      async resolveProfile() {
        return {
          defaultModel: model,
          workspace,
          instructions: '测试',
          tools: {
            read_file: 'allow',
            find_files: 'allow',
            create_file: 'ask',
            edit_file: 'ask',
          },
        }
      },
    })

    return { ...h, [Symbol.asyncDispose]: h.close }
  }

  async function requestCheck() {
    using db = new DatabaseSync(file)
    const [session] = await createSqliteSessionCatalog(db).list()
    assert.ok(session)
    const sessionId = session.id
    const previous = db.prepare('SELECT id FROM turn_pauses').get()?.id
    assert.ok(typeof previous === 'string')
    const active = db.prepare(`
      SELECT status FROM tool_attempts WHERE status = 'started'
    `).all()
    expect(active).toHaveLength(1)

    await using h = reopen(db)
    const pause = await getPause(h, sessionId)
    assert.ok(pause?.reason === 'tool-interruption')
    expect(pause.pauseId).not.toBe(previous)
    expect(pause.status).toBe('ready')
    expect(pause.calls.map(c => c.status)).toEqual(['returned', 'started', 'planned'])

    const stale = { sessionId, pauseId: previous }
    await expect(h.cancelTurn(stale)).rejects.toBeInstanceOf(TurnConflictError)
    await expect(h.resumeSession(stale)).rejects.toBeInstanceOf(TurnConflictError)

    const result = await h.resumeSession(pause)
    assert.ok(result.status === 'paused')
    const approval = await getPause(h, sessionId)
    assert.ok(approval?.reason === 'tool-approval')
    const request = approval.calls[1]?.approvalRequest
    assert.ok(request?.purpose === 'reconcile')
    expect(approval.pauseId).not.toBe(pause.pauseId)
    expect(checkCreate).not.toHaveBeenCalled()
    expect(checkEdit).not.toHaveBeenCalled()

    await h.decideApproval(approval, {
      id: request.id,
      decision: 'approved',
      decidedBy: 'reviewer',
    })
    expect(await h.getTurns(sessionId)).toEqual([])
    expect(model.doStreamCalls).toHaveLength(0)
    return { sessionId, pauseId: approval.pauseId }
  }

  const ref = await requestCheck()
  using db = new DatabaseSync(file)
  await using h = reopen(db)
  expect(await getPause(h, ref.sessionId)).toMatchObject({ ...ref, status: 'ready' })
  expect(checkCreate).not.toHaveBeenCalled()
  expect(checkEdit).not.toHaveBeenCalled()
  expect(model.doStreamCalls).toHaveLength(0)

  await h.resumeSession(ref)

  expect(checkCreate).toHaveBeenCalledTimes(toolName === 'create_file'
    ? 1
    : 0)
  expect(checkEdit).toHaveBeenCalledTimes(toolName === 'edit_file'
    ? 1
    : 0)
  expect(readFileSync(path, 'utf8')).toBe(expected)
  const [saved] = await h.getTurns(ref.sessionId)
  assert.ok(saved)
  expect(saved.reason).toBe('stop')
  expect(model.doStreamCalls).toHaveLength(1)

  const results = saved.steps.at(-2)?.localToolResults
  expect(results).toMatchObject([
    {
      toolName: 'find_files',
      output: { type: 'json' },
    },
    {
      toolName,
      output: {
        type: 'json',
        value: { result: 'already-satisfied' },
      },
    },
    {
      toolName: 'read_file',
      output: {
        type: 'json',
        value: { text: '1: export const answer = 42' },
      },
    },
  ])

  const prompt = model.doStreamCalls[0]?.prompt
  expect(prompt?.at(-1)).toMatchObject({
    role: 'tool',
    content: results?.map(({ toolCallId, output }) => ({ toolCallId, output })),
  })
  expect(JSON.stringify(prompt)).not.toContain('targetVersion')
  const outcomes = saved.steps.at(-2)?.localCalls.map(call => call.outcome)
  expect(outcomes).toEqual(['returned', 'reconciled', 'returned'])
  expect(create).not.toHaveBeenCalled()
  expect(edit).not.toHaveBeenCalled()
  expect(await getPause(h, ref.sessionId)).toBeNull()
  await expect(h.resumeSession(ref)).rejects.toBeInstanceOf(TurnConflictError)
}, 15_000)

function service(executionMode: 'parallel' | 'exclusive' = 'parallel') {
  const model = batchModel([1, 2].map(n => ({
    toolName: 'submit',
    input: { n },
  })))
  const execute = vi.fn(async (): Promise<ToolOutput> => {
    throw new Error('远端结果丢失')
  })
  const lookup = vi.fn(async (n: number): Promise<ToolCallReconciliationOutcome> => ({
    status: 'resolved',
    output: { type: 'error-text', value: `业务拒绝了请求 ${n}` },
  }))
  const submit = defineTool({
    description: '提交请求',
    executionMode,
    hasSideEffects: true,
    inputSchema: z.strictObject({
      n: z.number(),
    }),
    execute,

    reconcile({ n }) {
      return lookup(n)
    },
  })
  const settings: { policy: 'allow' | 'ask' | 'deny' } = { policy: 'allow' }

  function open(db: DatabaseSync, currentModel = model, maxSteps = 3) {
    const resolveProfile = vi.fn(async () => ({
      defaultModel: currentModel,
      instructions: '提交测试',
      tools: {
        submit: settings.policy,
        review: 'ask' as const,
      },
      workspace: await emptyWorkspace,
    }))
    const harness = createHarness({
      sessionCatalog: createSqliteSessionCatalog(db),
      models: [currentModel],
      tools: { submit, review: submit },
      resolveProfile,
      maxSteps,
    })

    return { ...harness, resolveProfile, [Symbol.asyncDispose]: harness.close }
  }

  async function interrupt(db: DatabaseSync, maxSteps?: number): Promise<string> {
    await using h = open(db, model, maxSteps)
    const session = await h.createSession({ profileId: 'p' })
    await expect(session.runTurn('提交')).rejects.toThrow('远端结果丢失')
    return session.id
  }

  return {
    model,
    submit,
    execute,
    lookup,
    open,
    interrupt,
    settings,
  }
}

type Harness = ReturnType<typeof createHarness>

async function interruptedTools(h: Harness, sessionId: string): Promise<ToolInterruptionPause> {
  const pause = await getPause(h, sessionId)
  assert.ok(pause?.reason === 'tool-interruption')
  expect(pause.status).toBe('ready')
  return pause
}

async function requestReconciliation(h: Harness, sessionId: string): Promise<ToolApprovalPause> {
  const pause = await interruptedTools(h, sessionId)
  const result = await h.resumeSession(pause)
  assert.ok(result.status === 'paused')
  const approval = await getPause(h, sessionId)
  assert.ok(approval?.reason === 'tool-approval')
  expect(approval.status).toBe('waiting')
  expect(approval.pauseId).toBe(result.pause.pauseId)
  expect(approval.pauseId).not.toBe(pause.pauseId)
  return approval
}

it('连续重启和查询不执行操作，继续才核对，核对后新一轮审批仍需宿主答复', async () => {
  using db = new DatabaseSync(':memory:')
  const { open, interrupt, lookup, execute, model } = service()
  const id = await interrupt(db)
  const previous = open(db)
  const pause = await interruptedTools(previous, id)
  expect(pause.calls.map(call => call.status)).toEqual(['started', 'started'])
  expect(await getPause(previous, id)).toEqual(pause)
  await previous.close()

  const followUp = scriptedModel(() => [
    {
      toolName: 'review',
      input: { n: 3 },
    },
  ])
  {
    await using h = open(db, followUp)
    expect(await getPause(h, id)).toEqual(pause)
    expect(await h.getTurns(id)).toEqual([])
    expect(lookup).not.toHaveBeenCalled()
    expect(model.doStreamCalls).toHaveLength(1)
    expect(followUp.doStreamCalls).toHaveLength(0)

    const next = await h.resumeSession(pause)

    expect(next.status).toBe('paused')
    expect(lookup.mock.calls.map(([n]) => n)).toEqual([1, 2])
    expect(followUp.doStreamCalls[0]?.prompt.at(-1)).toMatchObject({
      role: 'tool',
      content: [1, 2].map(n => ({
        toolCallId: `call-${n}`,
        output: { type: 'error-text', value: `业务拒绝了请求 ${n}` },
      })),
    })
    await expect(h.resumeSession(pause)).rejects.toBeInstanceOf(TurnConflictError)
  }

  await using h = open(db, followUp)
  expect(await getPause(h, id)).toMatchObject({
    reason: 'tool-approval',
    status: 'waiting',
    calls: [
      {
        toolName: 'review',
        approvalRequest: { decision: null, purpose: 'execute' },
      },
    ],
  })
  expect(followUp.doStreamCalls).toHaveLength(1)
  expect(execute).toHaveBeenCalledTimes(2)
  expect(lookup).toHaveBeenCalledTimes(2)
})

it.each(['可用', '停用'])('原模型%s，末步核对后按原步数上限结束，不再解析执行配置或请求模型', async (availability) => {
  using db = new DatabaseSync(':memory:')
  const { open, interrupt, lookup, execute, model } = service()
  const id = await interrupt(db, 1)
  const alternate = new MockLanguageModelV4({ modelId: 'alternate' })
  await using h = open(db, availability === '停用'
    ? alternate
    : model)
  const pause = await interruptedTools(h, id)
  expect(h.resolveProfile).not.toHaveBeenCalled()
  expect(lookup).not.toHaveBeenCalled()

  const result = await h.resumeSession(pause)

  expect(result).toMatchObject({ status: 'finished', reason: 'step-limit', text: '' })
  expect(result.steps).toHaveLength(1)
  const [saved] = await h.getTurns(id)
  expect(saved?.reason).toBe('step-limit')
  expect(saved?.steps[0]?.localCalls.map(call => call.outcome)).toEqual(['reconciled', 'reconciled'])
  expect(result.steps[0]?.localToolResults).toEqual(saved?.steps[0]?.localToolResults)
  expect(await h.getSessionState(id)).toEqual({ status: 'idle' })
  expect(h.resolveProfile).toHaveBeenCalledTimes(1)
  expect(lookup.mock.calls.map(([n]) => n)).toEqual([1, 2])
  expect(execute).toHaveBeenCalledTimes(2)
  expect(model.doStreamCalls).toHaveLength(1)
  expect(alternate.doStreamCalls).toHaveLength(0)
})

it('长原文写入失败时回滚回执，再次核对仅发布一份错误原文，不重复提交', async () => {
  using db = new DatabaseSync(':memory:')
  const { open, execute, lookup } = service()
  const model = toolModel('submit', { n: 1 })
  const detail = '业务拒绝'.repeat(3000)
  execute.mockResolvedValue({
    type: 'text',
    value: '已受理'.repeat(3000),
  })
  lookup.mockResolvedValue({
    status: 'resolved',
    output: { type: 'error-text', value: detail },
  })

  await using h = open(db, model)
  const session = await h.createSession({ profileId: 'p' })
  db.exec(`
    CREATE TEMP TRIGGER fail_output AFTER INSERT ON tool_outputs
    BEGIN SELECT RAISE(ABORT, '原文未提交'); END;
  `)

  await expect(session.runTurn('提交')).rejects.toThrow('原文未提交')
  expect(db.prepare('SELECT status, output_json FROM tool_attempts').all()).toEqual([
    { status: 'interrupted', output_json: null },
  ])
  const pause = await interruptedTools(h, session.id)
  await expect(h.resumeSession(pause)).rejects.toThrow('原文未提交')
  expect(db.prepare('SELECT status, model_visible_output_json FROM tool_calls').all()).toEqual([
    { status: 'started', model_visible_output_json: null },
  ])
  expect(db.prepare('SELECT id FROM tool_outputs').all()).toEqual([])
  expect(model.doStreamCalls).toHaveLength(1)

  db.exec('DROP TRIGGER fail_output')
  const retry = await interruptedTools(h, session.id)
  const result = await h.resumeSession(retry)
  const [saved] = await h.getTurns(session.id)
  const output = saved?.steps[0]?.localToolResults[0]?.output
  assert.ok(output?.type === 'error-json')
  const { resultId } = z.object({
    resultId: z.uuid(),
    truncated: z.literal(true),
  }).parse(output.value)
  expect(db.prepare('SELECT id, format, content FROM tool_outputs').all()).toEqual([
    { id: resultId, format: 'text', content: detail },
  ])
  expect(result.steps[0]?.localToolResults[0]?.output).toEqual(output)
  expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject({
    role: 'tool',
    content: [
      { output },
    ],
  })
  expect(saved?.steps[0]?.localCalls[0]?.outcome).toBe('reconciled')
  expect(execute).toHaveBeenCalledTimes(1)
  expect(lookup).toHaveBeenCalledTimes(2)
})

it('部分核对出现技术故障，保存已确认项，重启后只重试未确认的调用', async () => {
  using db = new DatabaseSync(':memory:')
  const { open, interrupt, lookup, execute, model } = service()
  const id = await interrupt(db)
  lookup.mockResolvedValueOnce({
    status: 'resolved',
    output: { type: 'text', value: '第一项已完成' },
  })
  lookup.mockRejectedValueOnce(new Error('核对服务异常'))

  {
    await using h = open(db)
    const pause = await interruptedTools(h, id)
    await expect(h.resumeSession(pause)).rejects.toThrow('核对服务异常')

    const pending = await interruptedTools(h, id)
    expect(pending.calls.map(call => call.status)).toEqual(['reconciled', 'started'])
    expect(lookup.mock.calls.map(([n]) => n)).toEqual([1, 2])
    expect(model.doStreamCalls).toHaveLength(1)
  }

  await using next = open(db)
  const retry = await interruptedTools(next, id)
  expect(lookup).toHaveBeenCalledTimes(2)

  await next.resumeSession(retry)

  expect(lookup.mock.calls.map(([n]) => n)).toEqual([1, 2, 2])
  expect(execute).toHaveBeenCalledTimes(2)
  expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject({
    role: 'tool',
    content: [
      {
        output: { type: 'text', value: '第一项已完成' },
      },
      {
        output: { type: 'error-text', value: '业务拒绝了请求 2' },
      },
    ],
  })
  expect(JSON.stringify(model.doStreamCalls)).not.toContain('核对服务异常')
})

it('恢复时权限收紧，已获准的结果沿用，剩余写入单独审批', async () => {
  using db = new DatabaseSync(':memory:')
  const { open, lookup, execute, settings, model } = service('exclusive')
  execute.mockResolvedValueOnce({ type: 'text', value: '业务已受理' })
  const first = open(db)
  const session = await first.createSession({ profileId: 'p' })
  db.exec(`
    CREATE TEMP TRIGGER stop BEFORE UPDATE OF status ON tool_calls
    WHEN NEW.position = 1 AND NEW.status = 'started'
    BEGIN SELECT RAISE(ABORT, '第二项未启动'); END;
  `)
  await expect(session.runTurn('提交')).rejects.toThrow('第二项未启动')
  db.exec('DROP TRIGGER stop')
  await first.close()
  settings.policy = 'ask'

  await using next = open(db)
  const pause = await interruptedTools(next, session.id)
  expect(pause.calls.map(call => call.status)).toEqual(['returned', 'planned'])
  await next.resumeSession(pause)

  const approval = await getPause(next, session.id)
  assert.ok(approval?.reason === 'tool-approval')
  expect(approval.calls[0]?.approvalRequest).toBeNull()
  const request = approval.calls[1]?.approvalRequest
  assert.ok(request?.purpose === 'execute')
  await next.decideApproval(approval, {
    id: request.id,
    decision: 'rejected',
    decidedBy: 'reviewer',
  })

  await next.resumeSession(approval)

  expect(lookup).not.toHaveBeenCalled()
  expect(execute).toHaveBeenCalledTimes(1)
  expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject({
    role: 'tool',
    content: [
      {
        toolCallId: 'call-1',
        output: { type: 'text', value: '业务已受理' },
      },
      {
        toolCallId: 'call-2',
        output: { type: 'error-text', value: '用户拒绝了本次操作，操作未执行。' },
      },
    ],
  })
  const [saved] = await next.getTurns(session.id)
  expect(saved?.steps[0]?.localCalls.map(call => call.attempts.length)).toEqual([1, 0])
})

it('核对不阻塞其他会话，关闭时等待核对退出，重启后保留继续机会', async () => {
  using db = new DatabaseSync(':memory:')
  const { open, interrupt, lookup, execute, model } = service()
  const id = await interrupt(db)
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  lookup.mockImplementationOnce(async () => {
    entered.resolve()
    await release.promise
    return {
      status: 'resolved',
      output: { type: 'text', value: '已确认' },
    }
  })
  const h = open(db)
  const pause = await interruptedTools(h, id)
  const response = expect(h.resumeSession(pause)).rejects.toThrow('Harness 已关闭')
  await entered.promise
  let closed = false

  try {
    const other = await h.createSession({ profileId: 'p' })
    expect(await h.getSessionState(other.id)).toEqual({ status: 'idle' })
    expect(await h.getSessionState(id)).toMatchObject({ status: 'running' })
    expect(db.isTransaction).toBe(false)

    const closing = h.close().then(() => {
      closed = true
    })
    await Promise.resolve()
    expect(closed).toBe(false)
    release.resolve()
    await Promise.all([response, closing])
  }
  finally {
    release.resolve()
    await h.close()
  }

  expect(closed).toBe(true)
  expect(lookup).toHaveBeenCalledTimes(1)
  expect(model.doStreamCalls).toHaveLength(1)

  await using restarted = open(db)
  const pending = await interruptedTools(restarted, id)
  expect(await restarted.getSessionState(id)).toMatchObject({ cancelRequested: false })
  expect(lookup).toHaveBeenCalledTimes(1)
  await restarted.resumeSession(pending)
  expect(await restarted.getSessionState(id)).toEqual({ status: 'idle' })
  expect(execute).toHaveBeenCalledTimes(2)
  expect(model.doStreamCalls).toHaveLength(2)
})

it('核对逐项答复，一项拒绝一项批准，按原顺序将拒绝信息和业务失败交给模型', async () => {
  using db = new DatabaseSync(':memory:')
  const { open, interrupt, lookup, execute, settings, model } = service()
  const id = await interrupt(db)
  settings.policy = 'ask'
  await using h = open(db)
  const pending = await requestReconciliation(h, id)
  expect(lookup).not.toHaveBeenCalled()
  const [first, second] = pending.calls
  const rejected = first?.approvalRequest
  const approved = second?.approvalRequest
  assert.ok(rejected?.purpose === 'reconcile' && approved?.purpose === 'reconcile')

  await h.decideApproval(pending, {
    id: rejected.id,
    decision: 'rejected',
    decidedBy: 'alice',
    comment: '审批内部备注',
  })
  await expect(h.resumeSession(pending)).rejects.toBeInstanceOf(TurnConflictError)
  expect(lookup).not.toHaveBeenCalled()
  await h.decideApproval(pending, {
    id: approved.id,
    decision: 'approved',
    decidedBy: 'bob',
  })

  const turn = await h.resumeSession(pending)

  expect(turn).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(lookup.mock.calls.map(([n]) => n)).toEqual([2])
  expect(execute).toHaveBeenCalledTimes(2)
  const [saved] = await h.getTurns(id)
  assert.ok(saved)
  expect(saved.steps[0]?.localCalls.map(c => c.outcome)).toEqual(['unresolved', 'reconciled'])
  expect(saved.steps[0]?.localToolResults).toEqual(turn.steps[0]?.localToolResults)
  const expected = {
    role: 'tool',
    content: [
      {
        toolCallId: 'call-1',
        output: { type: 'error-text', value: '用户拒绝核对。原操作可能已生效，结果未知。' },
      },
      {
        toolCallId: 'call-2',
        output: { type: 'error-text', value: '业务拒绝了请求 2' },
      },
    ],
  }
  expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject(expected)

  const branch = await h.forkSession(id, saved.id)
  for (const session of [branch, await h.openSession(id)]) {
    await session.runTurn('查询进度')
    const prompt = model.doStreamCalls.at(-1)?.prompt
    expect(prompt?.find(message => message.role === 'tool')).toMatchObject(expected)
    expect(JSON.stringify(prompt)).not.toContain('审批内部备注')
    expect(JSON.stringify(prompt)).not.toContain('业务拒绝了请求 1')
  }
  expect(lookup.mock.calls.map(([n]) => n)).toEqual([2])
  expect(execute).toHaveBeenCalledTimes(2)
})

it.each(['stop', 'aborted'])('工具未提供核对能力时直接记录未知结果，轮次按 %s 收尾', async (reason) => {
  using db = new DatabaseSync(':memory:')
  const { open, interrupt, submit, execute, settings, model } = service()
  delete submit.reconcile
  const id = await interrupt(db)
  settings.policy = 'ask'

  await using h = open(db)
  const pause = await interruptedTools(h, id)
  if (reason === 'aborted')
    await h.cancelTurn(pause)

  const result = await h.resumeSession(pause)

  expect(result).toMatchObject({ status: 'finished', reason })
  expect(execute).toHaveBeenCalledTimes(2)
  expect(db.prepare('SELECT id FROM tool_approvals').all()).toEqual([])

  const [turn] = await h.getTurns(id)
  expect(turn?.steps[0]?.localCalls.map(call => call.outcome)).toEqual(['unresolved', 'unresolved'])

  const expected = [1, 2].map(n => ({
    toolCallId: `call-${n}`,
    output: { type: 'error-text', value: '无法确认原操作的结果。该操作可能已生效。' },
  }))
  expect(turn?.steps[0]?.localToolResults).toMatchObject(expected)

  if (reason === 'aborted')
    expect(model.doStreamCalls).toHaveLength(1)
  else
    expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject({ role: 'tool', content: expected })
})

it('核对正常返回未知时不泄露内部原因，原调用不再暂停或重放', async () => {
  using db = new DatabaseSync(':memory:')
  const { open, interrupt, lookup, execute, model } = service()
  const id = await interrupt(db)
  lookup.mockResolvedValueOnce({ status: 'unresolved', reason: '内部尚未确认' })
  await using h = open(db)
  const pause = await interruptedTools(h, id)

  const turn = await h.resumeSession(pause)

  expect(turn).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(lookup.mock.calls.map(([n]) => n)).toEqual([1, 2])
  expect(execute).toHaveBeenCalledTimes(2)
  expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject({
    role: 'tool',
    content: [
      {
        output: { type: 'error-text', value: '无法确认原操作的结果。该操作可能已生效。' },
      },
      {
        output: { type: 'error-text', value: '业务拒绝了请求 2' },
      },
    ],
  })
  expect(JSON.stringify(model.doStreamCalls)).not.toContain('内部尚未确认')
  const [saved] = await h.getTurns(id)
  expect(saved?.steps[0]?.localCalls.map(c => c.outcome)).toEqual(['unresolved', 'reconciled'])
  await expect(h.resumeSession(pause)).rejects.toBeInstanceOf(TurnConflictError)
  expect(lookup).toHaveBeenCalledTimes(2)
})

it('核对获批后失去权限，禁止查询且不推断原写入失败', async () => {
  using db = new DatabaseSync(':memory:')
  const { open, interrupt, lookup, execute, settings, model } = service()
  const id = await interrupt(db)
  settings.policy = 'ask'
  await using h = open(db)
  const pending = await requestReconciliation(h, id)
  for (const { approvalRequest } of pending.calls) {
    assert.ok(approvalRequest?.purpose === 'reconcile')
    await h.decideApproval(pending, {
      id: approvalRequest.id,
      decision: 'approved',
      decidedBy: 'bob',
    })
  }
  settings.policy = 'deny'

  const result = await h.resumeSession(pending)

  expect(result).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(lookup).not.toHaveBeenCalled()
  expect(execute).toHaveBeenCalledTimes(2)
  const [saved] = await h.getTurns(id)
  expect(saved?.steps[0]?.localCalls.map(c => c.outcome)).toEqual(['unresolved', 'unresolved'])
  expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject({
    role: 'tool',
    content: [1, 2].map(n => ({
      toolCallId: `call-${n}`,
      output: {
        type: 'error-text',
        value: expect.stringContaining('未知'),
      },
    })),
  })
})

async function interruptCancelledTurn(db: DatabaseSync) {
  const tools = service('exclusive')
  const { open, execute } = tools
  const controller = new AbortController()
  execute.mockImplementationOnce(async () => {
    controller.abort()
    throw new Error('写入中止')
  })

  await using h = open(db)
  const session = await h.createSession({ profileId: 'p' })
  await expect(session.runTurn('提交', { signal: controller.signal })).rejects.toThrow('写入中止')

  const pause = await interruptedTools(h, session.id)
  expect(await h.getSessionState(session.id)).toMatchObject({ cancelRequested: true })
  expect((await h.listSessions())[0]?.state).toMatchObject({
    status: 'paused',
    cancelRequested: true,
    pauseId: pause.pauseId,
  })

  return { ...tools, id: session.id, pause }
}

it('执行中取消后发生异常，当前进程即可查到暂停，重启后继续只核对已发出的请求', async () => {
  using db = new DatabaseSync(':memory:')
  const { open, id, pause, model, execute, lookup } = await interruptCancelledTurn(db)
  await using next = open(db)
  expect(await getPause(next, id)).toEqual(pause)
  expect(await next.getSessionState(id)).toMatchObject({ cancelRequested: true })
  expect(lookup).not.toHaveBeenCalled()

  const result = await next.resumeSession(pause)

  expect(result).toMatchObject({ status: 'finished', reason: 'aborted' })
  expect(await next.getSessionState(id)).toEqual({ status: 'idle' })
  const [saved] = await next.getTurns(id)
  expect(saved?.reason).toBe('aborted')
  expect(saved?.steps[0]?.localCalls.map(c => c.outcome)).toEqual(['reconciled', 'skipped'])
  expect(saved?.steps[0]?.localCalls[1]?.attempts).toEqual([])
  expect(execute).toHaveBeenCalledTimes(1)
  expect(lookup.mock.calls.map(([n]) => n)).toEqual([1])
  expect(model.doStreamCalls).toHaveLength(1)
})

it('暂停期间取消仍有未知结果时记录取消意图，技术失败后重启只重试核对', async () => {
  using db = new DatabaseSync(':memory:')
  const { open, interrupt, execute, lookup, model } = service('exclusive')
  const id = await interrupt(db)
  {
    await using h = open(db)
    const interruption = await interruptedTools(h, id)
    expect(interruption.calls.map(call => call.status)).toEqual(['started', 'planned'])
    expect(await h.getSessionState(id)).toMatchObject({ cancelRequested: false })

    const result = await h.cancelTurn(interruption)

    assert.ok(result.status === 'paused')
    expect(await h.getSessionState(id)).toMatchObject({
      status: 'paused',
      cancelRequested: true,
      pause: { pauseId: result.pause.pauseId },
    })
    expect(lookup).not.toHaveBeenCalled()
    lookup.mockRejectedValueOnce(new Error('查询中断'))
    await expect(h.resumeSession(result.pause)).rejects.toThrow('查询中断')
    expect(await h.getSessionState(id)).toMatchObject({ cancelRequested: true })
    expect(lookup).toHaveBeenCalledTimes(1)
  }

  await using next = open(db)
  const retry = await interruptedTools(next, id)
  expect(lookup).toHaveBeenCalledTimes(1)
  expect(await next.getSessionState(id)).toMatchObject({ cancelRequested: true })
  lookup.mockResolvedValueOnce({ status: 'unresolved', reason: '暂时无法确认' })

  const result = await next.resumeSession(retry)

  expect(result).toMatchObject({ status: 'finished', reason: 'aborted' })
  const [turn] = await next.getTurns(id)
  expect(turn?.steps[0]?.localCalls.map(c => c.outcome)).toEqual(['unresolved', 'skipped'])
  expect(lookup.mock.calls.map(([n]) => n)).toEqual([1, 1])
  expect(execute).toHaveBeenCalledTimes(1)
  expect(model.doStreamCalls).toHaveLength(1)
})

it.each(['approved', 'rejected'] as const)('已取消轮次的核对审批收到 %s，继续后完成收尾', async (decision) => {
  using db = new DatabaseSync(':memory:')
  const { open, id, model, execute, lookup, settings } = await interruptCancelledTurn(db)
  settings.policy = 'ask'
  await using h = open(db)
  const approval = await requestReconciliation(h, id)
  const request = approval.calls[0]?.approvalRequest
  assert.ok(request?.purpose === 'reconcile')
  expect(approval.calls[1]?.approvalRequest).toBeNull()
  expect(await h.getSessionState(id)).toMatchObject({ cancelRequested: true })
  await h.decideApproval(approval, {
    id: request.id,
    decision,
    decidedBy: 'reviewer',
  })

  const result = await h.resumeSession(approval)

  const approved = decision === 'approved'
  expect(result).toMatchObject({ status: 'finished', reason: 'aborted', text: '' })
  expect(await h.getSessionState(id)).toEqual({ status: 'idle' })
  const [saved] = await h.getTurns(id)
  expect(saved?.reason).toBe('aborted')
  expect(saved?.steps[0]?.localCalls.map(call => call.outcome)).toEqual([
    approved ? 'reconciled' : 'unresolved',
    'skipped',
  ])
  expect(result.steps[0]?.localToolResults).toEqual(saved?.steps[0]?.localToolResults)
  await expect(h.resumeSession(approval)).rejects.toBeInstanceOf(TurnConflictError)
  expect(execute).toHaveBeenCalledTimes(1)
  expect(lookup).toHaveBeenCalledTimes(approved ? 1 : 0)
  expect(model.doStreamCalls).toHaveLength(1)
})

it('等待核对答复时取消，重启沿用有效审批，拒绝后保留未知事实并结束轮次', async () => {
  using db = new DatabaseSync(':memory:')
  const { open, interrupt, model, execute, lookup, settings } = service('exclusive')
  const id = await interrupt(db)
  settings.policy = 'ask'
  const previous = open(db)
  const pending = await requestReconciliation(previous, id)
  const request = pending.calls[0]?.approvalRequest
  assert.ok(request?.purpose === 'reconcile')

  const cancelled = await previous.cancelTurn(pending)
  assert.ok(cancelled.status === 'paused')
  expect(cancelled.pause.pauseId).toBe(pending.pauseId)
  await previous.close()

  await using h = open(db)
  expect(await h.getSessionState(id)).toMatchObject({
    status: 'paused',
    cancelRequested: true,
    pause: { pauseId: pending.pauseId, status: 'waiting' },
  })
  await h.decideApproval(pending, {
    id: request.id,
    decision: 'rejected',
    decidedBy: 'reviewer',
  })
  const result = await h.resumeSession(pending)

  expect(result).toMatchObject({ status: 'finished', reason: 'aborted' })
  expect(model.doStreamCalls).toHaveLength(1)
  expect(lookup).not.toHaveBeenCalled()
  expect(execute).toHaveBeenCalledTimes(1)
  const [saved] = await h.getTurns(id)
  expect(saved?.steps[0]?.localToolResults[0]?.output).toEqual({
    type: 'error-text',
    value: '用户拒绝核对。原操作可能已生效，结果未知。',
  })
  expect(saved?.steps[0]?.localCalls.map(c => c.outcome)).toEqual(['unresolved', 'skipped'])
})

it('最后一项核对与取消终态共同提交，写入失败保留原副作用记录与取消意图', async () => {
  using db = new DatabaseSync(':memory:')
  const { open, id, model, execute, lookup } = await interruptCancelledTurn(db)
  await using h = open(db)
  const pause = await interruptedTools(h, id)
  db.exec(`
    CREATE TEMP TRIGGER fail_abort BEFORE UPDATE OF reason ON turns
    WHEN NEW.reason = 'aborted'
    BEGIN SELECT RAISE(ABORT, '取消未提交'); END;
  `)

  await expect(h.resumeSession(pause)).rejects.toThrow('取消未提交')

  expect(await h.getTurns(id)).toEqual([])
  expect(db.isTransaction).toBe(false)
  expect(db.prepare('SELECT status FROM tool_calls WHERE position = 0').get()?.status).toBe('started')
  expect(db.prepare('SELECT cancel_requested FROM turns').get()?.cancel_requested).toBe(1)
  db.exec('DROP TRIGGER fail_abort')

  const retry = await interruptedTools(h, id)
  const result = await h.resumeSession(retry)
  expect(result).toMatchObject({ status: 'finished', reason: 'aborted' })
  const [saved] = await h.getTurns(id)
  expect(saved?.steps[0]?.localCalls.map(call => call.outcome)).toEqual(['reconciled', 'skipped'])
  expect(lookup.mock.calls.map(([n]) => n)).toEqual([1, 1])
  expect(execute).toHaveBeenCalledTimes(1)
  expect(model.doStreamCalls).toHaveLength(1)
})

it('核对过程中停止，不得继续调度剩余调用或模型', async () => {
  using db = new DatabaseSync(':memory:')
  const { open, interrupt, lookup, execute, model } = service('exclusive')
  const id = await interrupt(db)
  await using h = open(db)
  const pause = await interruptedTools(h, id)
  const stop = new AbortController()
  lookup.mockImplementationOnce(async () => {
    expect(db.isTransaction).toBe(false)
    stop.abort(new Error('用户中止核对'))
    throw stop.signal.reason
  })

  await expect(h.resumeSession(pause, { signal: stop.signal })).rejects.toThrow('用户中止核对')

  const next = await interruptedTools(h, id)
  expect(await h.getSessionState(id)).toMatchObject({ cancelRequested: true })
  await expect(h.resumeSession(next)).resolves.toMatchObject({ status: 'finished', reason: 'aborted' })
  expect(lookup.mock.calls.map(([n]) => n)).toEqual([1, 1])
  expect(execute).toHaveBeenCalledTimes(1)
  expect(model.doStreamCalls).toHaveLength(1)
})

it('宿主在准备时生成操作 ID，审批重开和中断核对均读取首次保存的 ID', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'operation-'))
  const dbFile = join(root.path, 'db.sqlite')
  const model = toolModel('submit')
  const allocate = vi.fn(randomUUID)
  const submitted: string[] = []
  const checked: string[] = []
  const receipt = z.object({
    operationId: z.uuid(),
  })

  function open(db: DatabaseSync) {
    const submit = defineTool({
      hasSideEffects: true,
      description: '提交工单',
      inputSchema: z.strictObject({}),

      async prepare(): Promise<ToolPreparation> {
        return {
          status: 'prepared',
          recoveryData: {
            operationId: allocate(),
          },
          preview: '新建工单',
        }
      },

      async execute(_input, _context, data): Promise<never> {
        const { operationId } = receipt.parse(data)
        submitted.push(operationId)
        throw new Error('回执丢失')
      },

      async reconcile(_input, _context, data): Promise<ToolCallReconciliationOutcome> {
        const { operationId } = receipt.parse(data)
        checked.push(operationId)

        return {
          status: 'resolved',
          output: { type: 'text', value: '已提交' },
        }
      },
    })
    const h = createHarness({
      sessionCatalog: createSqliteSessionCatalog(db),
      models: [model],
      tools: { submit },

      async resolveProfile() {
        return {
          defaultModel: model,
          instructions: '测试',
          tools: { submit: 'ask' },
          workspace: await emptyWorkspace,
        }
      },
    })

    return { ...h, [Symbol.asyncDispose]: h.close }
  }

  async function requestExecution() {
    using db = new DatabaseSync(dbFile)
    await using h = open(db)
    const session = await h.createSession({ profileId: 'p' })
    await session.runTurn('提交工单')
    const pause = await getPause(h, session.id)
    assert.ok(pause?.reason === 'tool-approval')
    const call = pause.calls[0]
    assert.ok(call?.approvalRequest)
    expect(call).not.toHaveProperty('recoveryData')
    expect(call.preview).toBe('新建工单')
    expect(submitted).toEqual([])

    await h.decideApproval(pause, {
      id: call.approvalRequest.id,
      decision: 'approved',
      decidedBy: 'reviewer',
    })

    return pause
  }

  const approval = await requestExecution()

  {
    using db = new DatabaseSync(dbFile)
    await using h = open(db)

    expect(await getPause(h, approval.sessionId)).toMatchObject({
      reason: 'tool-approval',
      status: 'ready',
    })
    expect(submitted).toEqual([])
    await expect(h.resumeSession(approval)).rejects.toThrow('回执丢失')
  }

  using db = new DatabaseSync(dbFile)
  await using h = open(db)

  const check = await requestReconciliation(h, approval.sessionId)
  expect(checked).toEqual([])
  const request = check.calls[0]?.approvalRequest
  assert.ok(request?.purpose === 'reconcile')
  await h.decideApproval(check, {
    id: request.id,
    decision: 'approved',
    decidedBy: 'another-reviewer',
  })
  await h.resumeSession(check)
  expect(await getPause(h, approval.sessionId)).toBeNull()

  const [saved] = await h.getTurns(approval.sessionId)
  expect(saved?.reason).toBe('stop')
  expect(JSON.stringify(saved)).not.toContain('operationId')
  expect(allocate).toHaveBeenCalledTimes(1)
  expect(submitted).toEqual([allocate.mock.results[0]?.value])
  expect(checked).toEqual(submitted)
  expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).not.toContain(submitted[0])
})

it.each([
  { status: 'started', attempts: 2, value: '2' },
  { status: 'returned', attempts: 1, value: '1' },
])('只读工具停在 $status，显式继续仅重试未返回项', async ({ status, attempts, value }) => {
  using db = new DatabaseSync(':memory:')
  const model = toolModel('read')
  let version = 0
  const execute = vi.fn(async () => ({
    type: 'text' as const,
    value: String(++version),
  }))
  const read = defineTool({
    hasSideEffects: false,
    description: '读取',
    inputSchema: z.strictObject({}),
    execute,
  })

  function open() {
    const h = createHarness({
      sessionCatalog: createSqliteSessionCatalog(db),
      models: [model],
      tools: { read },

      async resolveProfile() {
        return {
          defaultModel: model,
          instructions: '读取',
          tools: { read: 'allow' },
          workspace: await emptyWorkspace,
        }
      },
    })

    return { ...h, [Symbol.asyncDispose]: h.close }
  }

  async function interrupt() {
    await using h = open()
    const session = await h.createSession({ profileId: 'p' })
    const event = status === 'started'
      ? 'UPDATE OF status ON tool_calls WHEN NEW.status = \'returned\''
      : 'INSERT ON steps WHEN NEW.step_no = 2'

    db.exec(`CREATE TRIGGER stop BEFORE ${event} BEGIN SELECT RAISE(ABORT, 'interrupted'); END;`)
    await expect(session.runTurn('读取')).rejects.toThrow('interrupted')

    db.exec('DROP TRIGGER stop')

    return session.id
  }

  const id = await interrupt()
  await using h = open()
  const pause = await interruptedTools(h, id)
  expect(pause.calls[0]?.status).toBe(status)
  expect(execute).toHaveBeenCalledTimes(1)
  expect(model.doStreamCalls).toHaveLength(1)

  await h.resumeSession(pause)

  const [saved] = await h.getTurns(id)
  expect(saved?.reason).toBe('stop')
  const call = saved?.steps[0]?.localCalls[0]
  expect(call?.outcome).toBe('returned')
  expect(call?.attempts).toHaveLength(attempts)
  expect(call?.attempts[0]?.reason).toBe('initial')
  if (status === 'started')
    expect(call?.attempts[0]?.status).toBe('interrupted')

  expect(call?.attempts.at(-1)).toMatchObject({
    reason: status === 'started'
      ? 'retry'
      : 'initial',
    status: 'returned',
    output: { value },
  })
  expect(execute).toHaveBeenCalledTimes(attempts)
  expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject({
    role: 'tool',
    content: [
      {
        output: { type: 'text', value },
      },
    ],
  })
})
