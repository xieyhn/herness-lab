import type { ToolInputs, ToolOutput } from '../src/agent/tool-catalog.ts'
import type { Profile } from '../src/harness.ts'
import { DatabaseSync } from 'node:sqlite'
import { assert, expect, it, onTestFinished, vi } from 'vitest'
import z from 'zod'
import { IncompleteTurnError } from '../src/agent/store.ts'
import { createToolCatalog, createToolStateStore, defineTool } from '../src/agent/tool-catalog.ts'
import { createHarness } from '../src/harness.ts'
import { createSqliteSessionCatalog } from '../src/storage/sqlite-catalog.ts'
import { createSqliteToolWriter } from '../src/storage/sqlite-tools.ts'
import { batchModel } from './model.ts'
import { emptyWorkspace } from './test-workspace.ts'

async function setup({ name = 'allowed', duplicateId = false, count = 1 } = {}) {
  const db = new DatabaseSync(':memory:')
  const model = batchModel(Array.from({ length: count }, (_, index) => ({
    toolName: name,
    input: { n: index + 1 },
  })), duplicateId)

  const parse = vi.fn((n: number) => n + 1)

  const execute = vi.fn(async ({ n }: { n: number }): Promise<ToolOutput> => {
    return {
      type: 'text',
      value: String(n),
    }
  })

  const tool = defineTool({
    hasSideEffects: false,
    description: '返回转换后的数字',
    inputSchema: z.strictObject({
      n: z.number().transform(parse),
    }),
    execute,
  })

  const tools = { allowed: tool, hidden: tool }

  const profile: Profile<ToolInputs<typeof tools>> = {
    workspace: await emptyWorkspace,
    instructions: 'v1',
    tools: { allowed: 'allow' },
    defaultModel: model,
  }

  const resolveProfile = vi.fn(async () => profile)

  const harness = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [model],
    tools,
    resolveProfile,
  })

  onTestFinished(async () => {
    try {
      await harness.close()
    }
    finally {
      db.close()
    }
  })

  const session = await harness.createSession({ profileId: 'demo' })

  return {
    db,
    model,
    parse,
    execute,
    tools,
    profile,
    resolveProfile,
    harness,
    session,
  }
}

it('只转换一次，执行、入库和下一次请求使用相同结果', async () => {
  const { session, harness, db, model, parse, execute } = await setup()

  const turn = await session.runTurn('计算')

  expect(turn).toMatchObject({ status: 'finished', reason: 'stop', text: 'OK' })
  expect(turn).not.toHaveProperty('pause')
  const step = turn.steps[0]
  assert.ok(step && step.model.status === 'responded')
  expect(step.model.finishReason).toBe('tool-calls')
  expect(step.model.messages.map(message => message.role)).toEqual(['assistant'])
  expect(step.localToolResults).toMatchObject([
    {
      toolCallId: 'call-1',
      output: { value: '2' },
    },
  ])
  expect(parse).toHaveBeenCalledTimes(1)
  expect(execute).toHaveBeenCalledTimes(1)

  expect(execute.mock.calls[0]?.[0]).toEqual({ n: 2 })

  const row = db.prepare(`
    SELECT json_extract(input_json, '$.n') AS n
    FROM tool_calls
  `).get()

  expect(row?.n).toBe(2)

  const [saved] = await harness.getTurns(session.id)

  expect(saved?.userMessage.content).toBe('计算')
  expect(saved?.steps[0]?.model).toEqual(step.model)
  expect(saved?.steps[0]?.localToolResults).toEqual(step.localToolResults)

  const call = saved?.steps[0]?.localCalls[0]

  expect(call?.outcome).toBe('returned')
  expect(model.doStreamCalls).toHaveLength(2)

  expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject({
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId: call?.toolCallId,
        output: { type: 'text', value: '2' },
      },
    ],
  })
})

it('工具复用同一个返回对象时，历史、实时结果和模型输入都保留每次调用的值', async () => {
  const { session, harness, model, execute } = await setup({ count: 2 })
  const shared = {
    type: 'json',
    value: { n: 0 },
  } satisfies ToolOutput
  execute.mockImplementation(async ({ n }) => {
    shared.value.n = n
    return shared
  })

  const turn = await session.runTurn('依次计算两个数字')
  const [saved] = await harness.getTurns(session.id)
  const results = [2, 3].map((n, index) => ({
    toolCallId: `call-${index + 1}`,
    output: {
      type: 'json',
      value: { n },
    },
  }))

  expect(saved?.steps[0]?.localToolResults).toMatchObject(results)
  expect(turn.steps[0]?.localToolResults).toMatchObject(results)
  expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject({ role: 'tool', content: results })
})

it('只在 Profile 中出现的内置查询规则不影响工具装配', async () => {
  const { profile, session, model, execute } = await setup()
  Object.assign(profile.tools, { read_tool_output: 'ask', search_tool_output: 'deny' })

  const turn = await session.runTurn('执行工具')
  expect(turn).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(execute).toHaveBeenCalledOnce()
  expect(model.doStreamCalls[0]?.tools?.map(tool => tool.name)).toEqual([
    'allowed',
    'read_tool_output',
    'search_tool_output',
  ])
})

it('profile 引用未注册的业务工具时仍然拒绝启动轮次', async () => {
  const { profile, session, model } = await setup()
  Object.assign(profile.tools, { unknown_tool: 'allow' })
  await expect(session.runTurn('执行工具')).rejects.toThrow('未注册的工具')
  expect(model.doStreamCalls).toHaveLength(0)
})

it('执行工具时更新 Profile，本轮保持原配置，下一轮生效', async () => {
  const { session, profile, model, execute, resolveProfile, harness } = await setup()

  execute.mockImplementationOnce(async () => {
    profile.instructions = 'v2'
    profile.tools = { hidden: 'allow' }

    return { type: 'text', value: '2' }
  })

  const first = session.runTurn('第一次')
  const second = session.startTurn('第二次')
  expect(await second.steer('尚未出队')).toEqual({ status: 'not-active' })
  expect(await first).toMatchObject({
    instructions: 'v1',
    toolNames: ['allowed', 'read_tool_output', 'search_tool_output'],
  })
  expect(await second.result).toMatchObject({
    instructions: 'v2',
    toolNames: ['hidden', 'read_tool_output', 'search_tool_output'],
  })

  expect(resolveProfile).toHaveBeenCalledTimes(3)
  expect(execute).toHaveBeenCalledTimes(1)

  const requests = model.doStreamCalls

  expect(requests.map(r => r.prompt[0]?.content)).toEqual([
    'v1',
    'v1',
    'v2',
    'v2',
  ])

  expect(requests.map(r => r.tools?.[0]?.name)).toEqual([
    'allowed',
    'allowed',
    'hidden',
    'hidden',
  ])

  const history = await harness.getTurns(session.id)

  expect(history.map(t => t.instructions)).toEqual(['v1', 'v2'])

  expect(history.map(t => t.toolNames)).toEqual([
    ['allowed', 'read_tool_output', 'search_tool_output'],
    ['hidden', 'read_tool_output', 'search_tool_output'],
  ])
})

it('重复调用 ID 阻止本步的所有执行', async () => {
  const { session, execute, harness, model } = await setup({ duplicateId: true })

  const turn = await session.runTurn('重复')

  expect(turn).toMatchObject({ status: 'finished', reason: 'request-failed' })
  expect(execute).not.toHaveBeenCalled()
  expect(model.doStreamCalls).toHaveLength(1)

  const [saved] = await harness.getTurns(session.id)

  expect(saved?.steps[0]?.model).toEqual(turn.steps[0]?.model)
  expect(saved?.steps[0]?.model).not.toHaveProperty('messages')
  expect(saved?.steps[0]).toMatchObject({
    model: {
      status: 'request-failed',
      usage: { totalTokens: 2 },
    },
    localToolResults: [],
    localCalls: [],
  })
})

it('名单外工具不可查找，SDK 的错误结果会送回模型', async () => {
  const { session, tools, profile, execute, model, harness } = await setup({ name: 'hidden' })

  const { getTool } = createToolCatalog(tools).selectTools(profile.tools, {
    toolOutputs: {
      canRead: async () => false,
      read: async () => undefined,
    },
    maxToolOutputChars: 8000,
    getHarnessToolState: createToolStateStore(),
    getSessionToolState: createToolStateStore(),
    sessionId: session.id,
    profileId: session.profileId,
    signal: new AbortController().signal,
    workspace: profile.workspace,
  })

  expect(getTool('hidden')).toBeUndefined()

  await session.runTurn('越界')

  expect(execute).not.toHaveBeenCalled()

  const [saved] = await harness.getTurns(session.id)

  const step = saved?.steps[0]
  assert.ok(step && step.model.status === 'responded')
  expect(step.localCalls).toEqual([])
  expect(step.localToolResults).toEqual([])
  expect(step.model.messages.map(message => message.role)).toEqual(['assistant', 'tool'])

  expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject({
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolName: 'hidden',
        toolCallId: 'call-1',
        output: { type: 'error-text' },
      },
    ],
  })
})

it('同一步混合允许、审批、拒绝时，保存全部判定后暂停，允许的调用也不启动', async () => {
  const { session, profile, parse, execute, model, harness, db } = await setup({ count: 3 })
  const inputs: number[] = []
  profile.tools.allowed = async ({ n }, context) => {
    inputs.push(n)
    if (context.sessionId !== session.id || context.profileId !== 'demo' || context.workspace !== profile.workspace)
      throw new Error('上下文错误')
    if (n === 2)
      return 'allow'
    if (n === 3)
      return { action: 'ask', reason: '需要复核' }
    return 'deny'
  }

  const turn = await session.runTurn('分别判断')

  expect(turn).toMatchObject({
    status: 'paused',
    pause: { reason: 'tool-approval', stepNo: 1 },
    steps: [],
  })
  expect(turn).not.toHaveProperty('reason')
  expect(turn).not.toHaveProperty('text')
  assert.ok(turn.status === 'paused')
  expect(turn.pause).not.toHaveProperty('unusedSupplementCount')
  expect(parse).toHaveBeenCalledTimes(3)
  expect(inputs).toEqual([2, 3, 4])
  expect(execute).not.toHaveBeenCalled()
  expect(model.doStreamCalls).toHaveLength(1)
  expect(db.isTransaction).toBe(false)
  expect(await harness.getTurns(session.id)).toEqual([])

  const storedPause = db.prepare(`
    SELECT
      t.reason,
      p.id AS pause_id,
      p.reason AS pause_reason,
      p.status,
      s.finish_reason,
      s.total_tokens
    FROM steps s
    JOIN turns t ON t.id = s.turn_id
    JOIN turn_pauses p ON p.step_id = s.id AND p.turn_id = t.id
  `).get()

  expect(storedPause).toEqual({
    reason: null,
    pause_id: turn.pause.pauseId,
    pause_reason: 'tool-approval',
    status: 'waiting',
    finish_reason: 'tool-calls',
    total_tokens: 2,
  })

  expect(db.prepare(`
    SELECT json_extract(input_json, '$.n') AS n, permission, status, model_visible_output_json
    FROM tool_calls ORDER BY position
  `).all()).toEqual([
    {
      n: 2,
      permission: 'allow',
      status: 'planned',
      model_visible_output_json: null,
    },
    {
      n: 3,
      permission: 'ask',
      status: 'planned',
      model_visible_output_json: null,
    },
    {
      n: 4,
      permission: 'deny',
      status: 'skipped',
      model_visible_output_json: expect.any(String),
    },
  ])
  expect(db.prepare(`
    SELECT a.pause_id, a.call_id, c.permission_reason, a.decision, a.decided_by, a.decided_at
    FROM tool_approvals a JOIN tool_calls c USING (step_id, call_id)
  `).all()).toEqual([
    {
      pause_id: turn.pause.pauseId,
      call_id: 'call-2',
      permission_reason: '需要复核',
      decision: null,
      decided_by: null,
      decided_at: null,
    },
  ])

  await expect(session.runTurn('下一轮')).rejects.toBeInstanceOf(IncompleteTurnError)
  expect(model.doStreamCalls).toHaveLength(1)
})

it('策略复用结果对象时，每次调用保留各自的判定和审批请求', async () => {
  const { session, profile, db, execute } = await setup({ count: 3 })
  const decision: { action: 'ask' | 'deny', reason: string } = { action: 'ask', reason: '' }
  profile.tools.allowed = ({ n }) => {
    decision.action = n === 4
      ? 'deny'
      : 'ask'
    decision.reason = `规则 ${n}`
    return decision
  }

  expect((await session.runTurn('按次审批')).status).toBe('paused')
  expect(execute).not.toHaveBeenCalled()
  const rows = db.prepare(`
    SELECT c.permission_reason, a.id
    FROM tool_calls c LEFT JOIN tool_approvals a USING (step_id, call_id)
    ORDER BY c.position
  `).all()
  expect(rows).toEqual([
    {
      permission_reason: '规则 2',
      id: expect.any(String),
    },
    {
      permission_reason: '规则 3',
      id: expect.any(String),
    },
    { permission_reason: '规则 4', id: null },
  ])
  expect(rows[0]?.id).not.toBe(rows[1]?.id)
})

it('固定拒绝的工具对模型可见，内部原因只留在权限记录中', async () => {
  const { session, profile, execute, model, db, harness } = await setup()
  profile.tools.allowed = { action: 'deny', reason: 'internal-policy' }
  const turn = await session.runTurn('受限调用')

  expect(turn).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(execute).not.toHaveBeenCalled()
  expect(model.doStreamCalls[0]?.tools?.map(tool => tool.name)).toEqual([
    'allowed',
    'read_tool_output',
    'search_tool_output',
  ])
  expect(db.prepare('SELECT permission_reason, status FROM tool_calls').get()).toEqual({
    permission_reason: 'internal-policy',
    status: 'skipped',
  })
  const output = { type: 'error-text', value: '当前请求不允许执行该操作' }
  const result = {
    role: 'tool',
    content: [
      { toolCallId: 'call-1', output },
    ],
  }
  expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject(result)
  const [saved] = await harness.getTurns(session.id)
  expect(saved?.steps[0]?.localToolResults).toMatchObject(result.content)
  expect(JSON.stringify(model.doStreamCalls)).not.toContain('internal-policy')
})

it('策略异常时仅拒绝对应调用，其他结果仍按调用顺序回传', async () => {
  const { session, profile, execute, model, db } = await setup({ count: 2 })
  profile.tools.allowed = async ({ n }) => {
    if (n === 2)
      throw new Error('private-error')
    return 'allow' as const
  }

  expect(await session.runTurn('检查')).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(execute).toHaveBeenCalledTimes(1)
  expect(execute.mock.calls[0]?.[0]).toEqual({ n: 3 })
  expect(db.prepare('SELECT permission_reason FROM tool_calls WHERE permission = ?').get('deny'))
    .toEqual({ permission_reason: '权限检查失败' })
  expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject({
    role: 'tool',
    content: [
      {
        toolCallId: 'call-1',
        output: { type: 'error-text' },
      },
      {
        toolCallId: 'call-2',
        output: { type: 'text', value: '3' },
      },
    ],
  })
  expect(JSON.stringify(model.doStreamCalls)).not.toContain('private-error')
})

it('修改固定权限对象只影响下次选取的工具', async () => {
  const { tools, profile, session } = await setup()
  const rule = { action: 'ask' as const, reason: '原规则' }
  profile.tools.allowed = rule
  const catalog = createToolCatalog(tools)
  const context = {
    toolOutputs: {
      canRead: async () => false,
      read: async () => undefined,
    },
    maxToolOutputChars: 8000,
    getHarnessToolState: createToolStateStore(),
    getSessionToolState: createToolStateStore(),
    sessionId: session.id,
    profileId: session.profileId,
    workspace: profile.workspace,
    signal: new AbortController().signal,
  }
  const before = catalog.selectTools(profile.tools, context)
  rule.reason = '新规则'
  const after = catalog.selectTools(profile.tools, context)

  expect(await before.getTool('allowed')?.decide({ n: 2 })).toEqual({ action: 'ask', reason: '原规则' })
  expect(await after.getTool('allowed')?.decide({ n: 2 })).toEqual({ action: 'ask', reason: '新规则' })
})

it('判定途中取消，之前的 ask 不产生审批，整步跳过', async () => {
  const { session, profile, execute, model, db } = await setup({ count: 3 })
  const controller = new AbortController()
  const inputs: number[] = []
  profile.tools.allowed = ({ n }) => {
    inputs.push(n)
    if (n === 3)
      controller.abort()
    return 'ask'
  }

  const turn = await session.runTurn('停止', { signal: controller.signal })
  expect(turn).toMatchObject({ status: 'finished', reason: 'aborted' })
  expect(inputs).toEqual([2, 3])
  expect(execute).not.toHaveBeenCalled()
  expect(model.doStreamCalls).toHaveLength(1)
  expect(db.prepare('SELECT id FROM tool_approvals').all()).toEqual([])
  expect(db.prepare('SELECT status, permission_reason FROM tool_calls').all())
    .toEqual(Array.from({ length: 3 }, () => ({ status: 'skipped', permission_reason: '用户已停止' })))
})

it('第二条审批写入失败，回滚本步响应和所有审批，保留原模型步骤等待恢复', async () => {
  const { session, profile, db, execute } = await setup({ count: 2 })
  profile.tools.allowed = 'ask'
  db.exec(`
    CREATE TRIGGER fail_approval BEFORE INSERT ON tool_approvals
    WHEN NEW.call_id = 'call-2'
    BEGIN SELECT RAISE(ABORT, 'approval failed'); END;
  `)

  await expect(session.runTurn('审批')).rejects.toThrow('approval failed')
  expect(execute).not.toHaveBeenCalled()
  expect(db.isTransaction).toBe(false)
  expect(db.prepare(`
    SELECT finish_reason, total_tokens, usage_details_json
    FROM steps
  `).get()).toEqual({
    finish_reason: null,
    total_tokens: null,
    usage_details_json: null,
  })
  expect(db.prepare('SELECT * FROM messages').all()).toEqual([])
  expect(db.prepare('SELECT reason, status FROM turn_pauses').all()).toEqual([
    { reason: 'model-interruption', status: 'ready' },
  ])
  expect(db.prepare('SELECT * FROM tool_calls').all()).toEqual([])
  expect(db.prepare('SELECT * FROM tool_approvals').all()).toEqual([])
})

it('存储层阻止在暂停时启动或跳过工具，解除暂停也不能替代审批', async () => {
  const { session, profile, db } = await setup({ count: 2 })
  profile.tools.allowed = ({ n }) => n === 2
    ? 'allow'
    : 'ask'
  const turn = await session.runTurn('审批')
  assert.ok(turn.status === 'paused')

  const stepId = db.prepare('SELECT id FROM steps').get()?.id
  assert.ok(typeof stepId === 'number')
  const { recordTool } = createSqliteToolWriter(db, turn.pause.pauseId)
  const start = (toolCallId: string) => recordTool(stepId, {
    type: 'tool-start',
    toolCallId,
    reason: 'initial',
  })

  expect(() => start('call-1')).toThrow('当前状态不允许')
  expect(() => recordTool(stepId, {
    type: 'tool-end',
    toolCallId: 'call-2',
    outcome: 'skipped',
    output: { type: 'error-text', value: '跳过' },
  })).toThrow('当前状态不允许')

  db.prepare(`
    UPDATE turn_pauses SET status = 'resumed', closed_at = ? WHERE step_id = ?
  `).run(new Date().toISOString(), stepId)

  expect(() => start('call-2')).toThrow('当前状态不允许')
})

it('不能无损保存的已转换参数不会被提交给审批人', async () => {
  const { session, profile, parse, execute, db } = await setup()
  profile.tools.allowed = 'ask'
  parse.mockReturnValueOnce(Number.NaN)
  await expect(session.runTurn('参数转换')).rejects.toThrow('无损保存')
  expect(execute).not.toHaveBeenCalled()
  expect(db.prepare('SELECT * FROM tool_calls').all()).toEqual([])
  expect(db.prepare('SELECT * FROM tool_approvals').all()).toEqual([])
})

it('提前取消不请求模型也不创建历史', async () => {
  const { session, model, harness } = await setup()

  const signal = AbortSignal.abort()

  await expect(
    session.runTurn('取消', { signal }),
  ).rejects.toMatchObject({
    name: 'AbortError',
  })

  expect(model.doStreamCalls).toHaveLength(0)
  expect(await harness.getTurns(session.id)).toEqual([])
})

it.each(['planned', 'started'])('写入 %s 时取消，跳过工具执行', async (status) => {
  const { session, execute, db } = await setup()

  const controller = new AbortController()

  db.function('cancel_turn', () => {
    controller.abort()
    return 0
  })

  if (status === 'planned') {
    db.exec(`
      CREATE TRIGGER cancel_plan AFTER INSERT ON tool_calls
      BEGIN SELECT cancel_turn(); END;

      CREATE TRIGGER forbid_start BEFORE UPDATE ON tool_calls
      WHEN NEW.status = 'started'
      BEGIN SELECT RAISE(ABORT, 'unexpected start'); END;
    `)
  }
  else {
    db.exec(`
      CREATE TRIGGER cancel_start AFTER UPDATE ON tool_calls
      WHEN NEW.status = 'started'
      BEGIN SELECT cancel_turn(); END;
    `)
  }

  const turn = await session.runTurn('停止', {
    signal: controller.signal,
  })

  expect(turn).toMatchObject({ status: 'finished', reason: 'aborted' })
  expect(execute).not.toHaveBeenCalled()

  expect(
    db.prepare('SELECT status FROM tool_calls').get()?.status,
  ).toBe('skipped')
})

it('写入 started 失败，保留 planned 并暂停会话', async () => {
  const { session, execute, db } = await setup()

  db.exec(`
    CREATE TRIGGER fail_start BEFORE UPDATE ON tool_calls
    WHEN NEW.status = 'started'
    BEGIN SELECT RAISE(ABORT, 'start failed'); END;
  `)

  await expect(
    session.runTurn('执行'),
  ).rejects.toThrow('start failed')

  expect(execute).not.toHaveBeenCalled()

  expect(
    db.prepare('SELECT status FROM tool_calls').get()?.status,
  ).toBe('planned')

  await expect(
    session.runTurn('再试'),
  ).rejects.toBeInstanceOf(IncompleteTurnError)
})
