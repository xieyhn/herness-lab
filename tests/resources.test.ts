import type { Turn } from '../src/agent/session.ts'
import type { ProjectWorkspace } from '../src/workspace/workspace.ts'
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, expect, it } from 'vitest'
import { IncompleteTurnError } from '../src/agent/store.ts'
import { createHarness } from '../src/harness.ts'
import { createSqliteSessionCatalog } from '../src/storage/sqlite-catalog.ts'
import { fileTools } from '../src/tools/files.ts'
import { orderTools } from '../src/tools/orders.ts'
import { openWorkspace } from '../src/workspace/workspace.ts'
import { toolModel } from './model.ts'
import { getPause } from './pause.ts'

function result(turn: Turn) {
  expect(turn).toMatchObject({ status: 'finished', reason: 'stop' })

  const part = turn.steps[0]?.localToolResults[0]

  assert.ok(part?.type === 'tool-result' && part.output.type === 'json')

  return part.output.value
}

it('并发会话读取各自的项目目录', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'projects-'))
  using db = new DatabaseSync(':memory:')

  const model = toolModel('read_file', {
    path: 'package.json',
  })

  const projects = new Map<string, ProjectWorkspace>()

  for (const id of ['a', 'b']) {
    const cwd = join(root.path, id)

    mkdirSync(cwd)

    writeFileSync(
      join(cwd, 'package.json'),
      JSON.stringify({ packageManager: id }),
    )

    projects.set(id, await openWorkspace(cwd))
  }

  const h = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [model],
    tools: fileTools,

    async resolveProfile(id: string) {
      const resource = projects.get(id)

      if (!resource)
        throw new Error('项目不可用')

      return {
        resource,
        instructions: '查项目',
        tools: {
          read_file: 'allow',
        },
        defaultModel: model,
      }
    },
  })

  try {
    const a = await h.createSession({ profileId: 'a' })
    const b = await h.createSession({ profileId: 'b' })

    const turns = await Promise.all([
      a.runTurn('查'),
      b.runTurn('查'),
    ])

    expect(turns.map(result)).toMatchObject([
      {
        text: expect.stringContaining('"packageManager":"a"'),
      },
      {
        text: expect.stringContaining('"packageManager":"b"'),
      },
    ])

    const marker = basename(root.path)

    expect(JSON.stringify(model.doStreamCalls)).not.toContain(marker)

    expect(
      JSON.stringify(await h.getTurns(a.id)),
    ).not.toContain(marker)

    const input = {
      path: 'package.json',
      cwd: join(root.path, 'b'),
    }

    expect(
      fileTools.read_file.inputSchema.safeParse(input).success,
    ).toBe(false)

    projects.delete('a')

    await expect(
      a.runTurn('再查'),
    ).rejects.toThrow('项目不可用')

    expect(model.doStreamCalls).toHaveLength(4)

    expect(await h.getTurns(a.id)).toHaveLength(1)
  }
  finally {
    await h.close()
  }
})

function shopHarness(db: DatabaseSync, permission: 'allow' | 'ask' = 'allow') {
  const model = toolModel('read_order', {
    orderId: '1001',
  })

  const shops = new Map<string, string>([
    ['east', '已发货'],
    ['west', '待付款'],
  ])

  const h = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [model],
    tools: orderTools,

    async resolveProfile(id: string) {
      const status = shops.get(id)

      if (!status)
        throw new Error('店铺不可用')

      const orders = new Map<string, string>()

      orders.set('1001', status)

      return {
        resource: { orders },
        instructions: '查订单',
        tools: {
          read_order: permission,
        },
        defaultModel: model,
      }
    },
  })

  return { h, model }
}

it('不同店铺查询同号订单', async () => {
  using db = new DatabaseSync(':memory:')

  const { h } = shopHarness(db)

  try {
    const east = await h.createSession({ profileId: 'east' })
    const west = await h.createSession({ profileId: 'west' })

    const turns = await Promise.all([
      east.runTurn('查'),
      west.runTurn('查'),
    ])

    expect(turns.map(result)).toEqual([
      { orderId: '1001', status: '已发货' },
      { orderId: '1001', status: '待付款' },
    ])

    const input = {
      orderId: '1001',
      shopId: 'west',
    }

    expect(
      orderTools.read_order.inputSchema.safeParse(input).success,
    ).toBe(false)
  }
  finally {
    await h.close()
  }
})

it('重开文件库后从历史分支，继承归属并独立续写', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'history-'))

  const file = join(root.path, 'test.sqlite')

  async function firstRun() {
    using db = new DatabaseSync(file)

    const { h } = shopHarness(db)

    try {
      const session = await h.createSession({ profileId: 'east' })

      await session.runTurn('第一次')

      return session.id
    }
    finally {
      await h.close()
    }
  }

  const id = await firstRun()

  using db = new DatabaseSync(file)

  const { h, model } = shopHarness(db)

  try {
    const session = await h.openSession(id)

    expect(session.profileId).toBe('east')

    const [first] = await h.getTurns(id)

    assert.ok(first)

    expect(first.userMessage.content).toBe('第一次')

    const branch = await h.forkSession(id, first.id)

    expect(branch.profileId).toBe('east')

    expect(
      result(await branch.runTurn('继续')),
    ).toEqual({
      orderId: '1001',
      status: '已发货',
    })

    const prompt = model.doStreamCalls[0]?.prompt

    expect(prompt?.map(m => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
      'assistant',
      'user',
    ])

    const history = await h.getTurns(branch.id)

    expect(
      history.map(turn => turn.ownerSessionId),
    ).toEqual([id, branch.id])

    expect(await h.getTurns(id)).toEqual([first])
  }
  finally {
    await h.close()
  }
})

it('关闭后重开文件库，原审批请求仍绑定同一次调用，不会重放或进入完成历史', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'approval-'))
  const file = join(root.path, 'test.sqlite')

  async function firstRun() {
    using db = new DatabaseSync(file)
    const { h } = shopHarness(db, 'ask')
    try {
      const session = await h.createSession({ profileId: 'east' })
      const turn = await session.runTurn('查订单')
      assert.ok(turn.status === 'paused')
      const approvalId = db.prepare('SELECT id FROM tool_approvals').get()?.id
      assert.ok(typeof approvalId === 'string')

      return { id: session.id, approvalId, pauseId: turn.pause.pauseId }
    }
    finally {
      await h.close()
    }
  }

  const { id, approvalId, pauseId } = await firstRun()

  using db = new DatabaseSync(file)
  const { h, model } = shopHarness(db)
  try {
    expect(await h.getTurns(id)).toEqual([])
    await expect(h.openSession(id)).rejects.toBeInstanceOf(IncompleteTurnError)
    expect(await getPause(h, id)).toMatchObject({
      sessionId: id,
      pauseId,
      reason: 'tool-approval',
      status: 'waiting',
      calls: [
        {
          hasSideEffects: false,
          approvalRequest: { id: approvalId, decision: null },
        },
      ],
    })
    expect(model.doStreamCalls).toHaveLength(0)

    const approvals = db.prepare(`
      SELECT
        a.id,
        a.decision,
        c.status,
        c.tool_name,
        json_extract(c.input_json, '$.orderId') AS order_id,
        p.reason AS pause_reason,
        p.id AS pause_id
      FROM tool_approvals a
      JOIN tool_calls c USING (step_id, call_id)
      JOIN steps s ON s.id = c.step_id
      JOIN turns t ON t.id = s.turn_id
      JOIN turn_pauses p ON p.id = a.pause_id AND p.step_id = s.id AND p.turn_id = t.id
      WHERE t.session_id = ? AND t.reason IS NULL
    `).all(id)

    expect(approvals).toEqual([
      {
        id: approvalId,
        decision: null,
        status: 'planned',
        tool_name: 'read_order',
        order_id: '1001',
        pause_id: pauseId,
        pause_reason: 'tool-approval',
      },
    ])
  }
  finally {
    await h.close()
  }
})
