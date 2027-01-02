import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import z from 'zod'
import { IncompleteTurnError } from '../src/agent/store.ts'
import { defineTool } from '../src/agent/tool-catalog.ts'
import { createHarness } from '../src/harness.ts'
import { createSqliteSessionCatalog } from '../src/storage/sqlite-catalog.ts'
import { batchModel } from './model.ts'
import { emptyWorkspace } from './test-workspace.ts'

type Name = 'read' | 'write'

function setup(names: Name[], work: (n: number) => Promise<void>, limit = 2) {
  const db = new DatabaseSync(':memory:')

  const model = batchModel(names.map((toolName, i) => ({
    toolName,
    input: { n: i + 1 },
  })))

  const probe = defineTool({
    hasSideEffects: false,
    description: '模拟操作',
    inputSchema: z.strictObject({
      n: z.number(),
    }),
    async execute({ n }) {
      await work(n)

      return {
        type: 'text',
        value: String(n),
      }
    },
  })

  const h = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [model],
    tools: {
      read: { ...probe, executionMode: 'parallel' },
      write: probe,
    },
    maxConcurrentTools: limit,

    async resolveProfile() {
      return {
        workspace: await emptyWorkspace,
        instructions: '测试',
        tools: {
          read: 'allow',
          write: 'allow',
        },
        defaultModel: model,
      }
    },
  })

  onTestFinished(async () => {
    try {
      await h.close()
    }
    finally {
      db.close()
    }
  })

  function states() {
    return db.prepare('SELECT status FROM tool_calls ORDER BY step_id, position')
      .all()
      .map(row => row.status)
  }

  function waitForStates(...expected: string[]) {
    return vi.waitFor(() => expect(states()).toEqual(expected))
  }

  const open = () => h.createSession({ profileId: 'demo' })

  return {
    db,
    h,
    open,
    model,
    states,
    waitForStates,
  }
}

it('读取有空位就补入，独占调用前后按组等待，结果按原顺序回传', async () => {
  const first = Promise.withResolvers<void>()
  const second = Promise.withResolvers<void>()
  const write = Promise.withResolvers<void>()

  const { h, open, model, waitForStates } = setup([
    'read',
    'read',
    'read',
    'write',
    'read',
  ], async (n) => {
    if (n === 1)
      await first.promise

    if (n === 2)
      await second.promise

    if (n === 4)
      await write.promise
  })

  const session = await open()
  const turn = session.runTurn('按顺序处理')

  try {
    await waitForStates('started', 'started', 'planned', 'planned', 'planned')

    second.resolve()

    await waitForStates('started', 'returned', 'returned', 'planned', 'planned')

    first.resolve()

    await waitForStates('returned', 'returned', 'returned', 'started', 'planned')
  }
  finally {
    first.resolve()
    second.resolve()
    write.resolve()
  }

  expect(await turn).toMatchObject({ status: 'finished', reason: 'stop' })

  const [saved] = await h.getTurns(session.id)

  const expected = {
    role: 'tool',
    content: [1, 2, 3, 4, 5].map(n => ({
      toolCallId: `call-${n}`,
      output: {
        type: 'text',
        value: String(n),
      },
    })),
  }

  expect(saved?.steps[0]?.localToolResults).toMatchObject(expected.content)
  expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject(expected)
})

it('同一 Profile 的两个 Session 各自执行独占工具', async () => {
  const gate = Promise.withResolvers<void>()

  const { open, waitForStates } = setup(['write'], () => gate.promise, 1)

  const a = await open()
  const b = await open()

  const turns = Promise.all([
    a.runTurn('A'),
    b.runTurn('B'),
  ])

  try {
    await waitForStates('started', 'started')
  }
  finally {
    gate.resolve()
  }

  expect(await turns).toMatchObject([
    { status: 'finished', reason: 'stop' },
    { status: 'finished', reason: 'stop' },
  ])
})

it('连续两个默认独占工具也要分开执行', async () => {
  const gate = Promise.withResolvers<void>()
  const work = vi.fn(() => gate.promise)

  const { open, waitForStates } = setup(['write', 'write'], work)

  const session = await open()
  const turn = session.runTurn('两次操作')

  try {
    await waitForStates('started', 'planned')
  }
  finally {
    gate.resolve()
  }

  expect(await turn).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(work).toHaveBeenCalledTimes(2)
})

it('取消后同组排队项和后续独占组都跳过', async () => {
  const gate = Promise.withResolvers<void>()
  const work = vi.fn(() => gate.promise)

  const { open, states } = setup(['read', 'read', 'write'], work, 1)

  const session = await open()
  const controller = new AbortController()

  const turn = session.runTurn('查完再写', {
    signal: controller.signal,
  })

  try {
    await vi.waitFor(() => expect(work).toHaveBeenCalledTimes(1))

    controller.abort()
  }
  finally {
    gate.resolve()
  }

  expect(await turn).toMatchObject({ status: 'finished', reason: 'aborted' })
  expect(work).toHaveBeenCalledTimes(1)
  expect(states()).toEqual(['returned', 'skipped', 'skipped'])
})

it('关闭时等待已启动的工具返回并保存结果，尚未开始的调用保持原计划', async () => {
  const gate = Promise.withResolvers<void>()
  const work = vi.fn(() => gate.promise)
  const { db, h, open, states, model } = setup(['read', 'read', 'write'], work, 1)
  const session = await open()
  const turn = session.runTurn('执行中关闭')
  const stopped = expect(turn).rejects.toThrow('Harness 已关闭')

  try {
    await vi.waitFor(() => expect(work).toHaveBeenCalledTimes(1))
    const closing = h.close()
    gate.resolve()
    await Promise.all([closing, stopped])
  }
  finally {
    gate.resolve()
  }

  expect(work).toHaveBeenCalledTimes(1)
  expect(states()).toEqual(['returned', 'planned', 'planned'])
  expect(model.doStreamCalls).toHaveLength(1)
  expect(db.prepare('SELECT status, output_json FROM tool_attempts').all()).toEqual([
    {
      status: 'returned',
      output_json: JSON.stringify({ type: 'text', value: '1' }),
    },
  ])
})

it('结果保存失败后停止补入，等待已运行的工具结束，保留未完成轮次', async () => {
  const gate = Promise.withResolvers<void>()

  const work = vi.fn(async (n: number) => {
    if (n === 1)
      await gate.promise
  })

  const { db, open, states, waitForStates } = setup(['read', 'read', 'read', 'write'], work)

  db.exec(`
    CREATE TRIGGER fail_second BEFORE UPDATE ON tool_calls
    WHEN NEW.position = 1 AND NEW.status = 'returned'
    BEGIN SELECT RAISE(ABORT, 'save failed'); END;
  `)

  const session = await open()

  const turn = session.runTurn('模拟写入失败')
  const failure = expect(turn).rejects.toThrow('save failed')

  try {
    await waitForStates('started', 'started', 'planned', 'planned')
  }
  finally {
    gate.resolve()
  }

  await failure

  expect(work).toHaveBeenCalledTimes(2)

  expect(states()).toEqual([
    'returned',
    'started',
    'planned',
    'planned',
  ])

  await expect(session.runTurn('继续')).rejects.toBeInstanceOf(IncompleteTurnError)
})
