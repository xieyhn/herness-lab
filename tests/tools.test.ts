import type { ToolOutput } from '../src/agent/tool-catalog.ts'
import type { Profile } from '../src/harness.ts'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import z from 'zod'
import { IncompleteTurnError } from '../src/agent/store.ts'
import { createToolCatalog, defineTool } from '../src/agent/tool-catalog.ts'
import { createHarness } from '../src/harness.ts'
import { createSqliteSessionCatalog } from '../src/storage/sqlite-catalog.ts'
import { toolModel } from './model.ts'

async function setup(name = 'allowed', duplicateId = false) {
  const db = new DatabaseSync(':memory:')
  const model = toolModel(name, { n: 1 }, duplicateId)

  const parse = vi.fn((n: number) => n + 1)

  const execute = vi.fn(async ({ n }: { n: number }): Promise<ToolOutput> => {
    return {
      type: 'text',
      value: String(n),
    }
  })

  const tool = defineTool({
    description: '返回转换后的数字',
    inputSchema: z.strictObject({
      n: z.number().transform(parse),
    }),
    execute,
  })

  const tools = { allowed: tool, hidden: tool }

  const profile: Profile<keyof typeof tools, unknown> = {
    resource: {},
    instructions: 'v1',
    tools: ['allowed'],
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

  expect(turn.text).toBe('OK')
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

it('执行工具时更新 Profile，本轮保持原配置，下一轮生效', async () => {
  const { session, profile, model, execute, resolveProfile, harness } = await setup()

  execute.mockImplementationOnce(async () => {
    profile.instructions = 'v2'
    profile.tools = ['hidden']

    return { type: 'text', value: '2' }
  })

  await session.runTurn('第一次')
  await session.runTurn('第二次')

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
    ['allowed'],
    ['hidden'],
  ])
})

it('重复调用 ID 阻止本步的所有执行', async () => {
  const { session, execute, harness, model } = await setup('allowed', true)

  const turn = await session.runTurn('重复')

  expect(turn.reason).toBe('request-failed')
  expect(execute).not.toHaveBeenCalled()
  expect(model.doStreamCalls).toHaveLength(1)

  const [saved] = await harness.getTurns(session.id)

  expect(saved?.steps[0]).toMatchObject({
    interruption: 'request-failed',
    localCalls: [],
  })
})

it('名单外工具不可查找，SDK 的错误结果会送回模型', async () => {
  const { session, tools, profile, execute, model, harness } = await setup('hidden')

  const { getTool } = createToolCatalog(tools).selectTools(profile.tools, {
    sessionId: session.id,
    profileId: session.profileId,
    signal: new AbortController().signal,
    resource: profile.resource,
  })

  expect(getTool('hidden')).toBeUndefined()

  await session.runTurn('越界')

  expect(execute).not.toHaveBeenCalled()

  const [saved] = await harness.getTurns(session.id)

  expect(saved?.steps[0]?.localCalls).toEqual([])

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

  expect(turn.reason).toBe('aborted')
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
