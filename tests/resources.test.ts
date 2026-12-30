import type { Turn } from '../src/agent/session.ts'
import type { Profile } from '../src/harness.ts'
import type { Shop } from '../src/tools/orders.ts'
import type { ProjectWorkspace } from '../src/workspace.ts'
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, expect, it } from 'vitest'
import { createHarness } from '../src/harness.ts'
import { createSqliteSessionCatalog } from '../src/storage/sqlite-catalog.ts'
import { fileTools } from '../src/tools/files.ts'
import { orderTools } from '../src/tools/orders.ts'
import { openWorkspace } from '../src/workspace.ts'
import { toolModel } from './model.ts'

function result(turn: Turn) {
  expect(turn.reason).toBe('stop')

  const message = turn.steps[0]?.outputMessages.at(-1)

  assert.ok(message?.role === 'tool')

  const part = message.content[0]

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

    async resolveProfile(
      id: string,
    ): Promise<Profile<keyof typeof fileTools, ProjectWorkspace>> {
      const resource = projects.get(id)

      if (!resource)
        throw new Error('项目不可用')

      return {
        resource,
        instructions: '查项目',
        tools: ['read_file'],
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

function shopHarness(db: DatabaseSync) {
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

    async resolveProfile(id: string): Promise<Profile<'read_order', Shop>> {
      const status = shops.get(id)

      if (!status)
        throw new Error('店铺不可用')

      const orders = new Map<string, string>()

      orders.set('1001', status)

      return {
        resource: { orders },
        instructions: '查订单',
        tools: ['read_order'],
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
