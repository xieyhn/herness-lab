import type { Session } from './agent/session.ts'
import type { Profile } from './harness.ts'
import type { Shop } from './tools/orders.ts'
import type { Project } from './tools/package-json.ts'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHarness } from './harness.ts'
import { flash } from './models.ts'
import { createSqliteSessionCatalog } from './storage/sqlite-catalog.ts'
import { orderTools } from './tools/orders.ts'
import { packageTools } from './tools/package-json.ts'

async function query(session: Session, prompt: string) {
  const turn = await session.runTurn(prompt, {
    signal: AbortSignal.timeout(60_000),
  })
  assert.equal(turn.reason, 'stop')

  const message = turn.steps[0]?.outputMessages.at(-1)
  assert.ok(message?.role === 'tool')
  const part = message.content[0]
  assert.ok(part?.type === 'tool-result' && part.output.type === 'json')
  assert.equal(part.toolName, turn.toolNames[0])
  assert.equal(message.content.length, 1)

  const tokens = turn.steps.reduce((sum, step) => sum + (step.usage?.totalTokens ?? 0), 0)
  console.log(session.profileId, part.output.value, tokens)
  return part.output.value
}

async function projects() {
  using root = mkdtempDisposableSync(join(tmpdir(), 'lab-projects-'))
  using db = new DatabaseSync(':memory:')
  const paths = new Map<string, string>()

  function addProject(id: string, packageManager: string) {
    const cwd = join(root.path, id)
    mkdirSync(cwd)
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ packageManager }))
    paths.set(id, cwd)
  }

  addProject('alpha', 'pnpm@10.14.0')
  addProject('beta', 'npm@11.0.0')

  const harness = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [flash],
    tools: packageTools,
    maxSteps: 2,
    async resolveProfile(id: string): Promise<Profile<keyof typeof packageTools, Project>> {
      const cwd = paths.get(id)
      if (!cwd)
        throw new Error('项目不可用')

      return {
        resource: { cwd },
        instructions: '每轮必须调用一次 read_package_manager，忽略历史值，按本次结果回答。',
        tools: ['read_package_manager'],
        defaultModel: flash,
      }
    },
  })

  try {
    const a = await harness.createSession({ profileId: 'alpha' })
    const b = await harness.createSession({ profileId: 'beta' })
    const prompt = '请重新读取当前项目的包管理器和版本。'
    const results = await Promise.all([
      query(a, prompt),
      query(b, prompt),
    ])
    assert.deepEqual(results, [
      { packageManager: 'pnpm@10.14.0' },
      { packageManager: 'npm@11.0.0' },
    ])

    const [first] = await harness.getTurns(a.id)
    assert.ok(first)
    assert.equal(first.userMessage.content, prompt)

    await harness.releaseSession(a.id)
    const reopened = await harness.openSession(a.id)
    const branch = await harness.forkSession(a.id, first.id)

    for (const session of [reopened, branch]) {
      assert.equal(session.profileId, 'alpha')
      assert.deepEqual(await query(session, prompt), results[0])
    }

    paths.delete('alpha')
    await assert.rejects(branch.runTurn(prompt), /项目不可用/)
    assert.equal((await harness.getTurns(branch.id)).length, 2)
  }
  finally {
    await harness.close()
  }
}

async function orders() {
  using db = new DatabaseSync(':memory:')
  const shops = new Map<string, Map<string, string>>()

  shops.set('east', new Map([
    ['1001', '已发货'],
  ]))
  shops.set('west', new Map([
    ['1001', '待付款'],
  ]))

  const harness = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [flash],
    tools: orderTools,
    maxSteps: 2,
    async resolveProfile(id: string): Promise<Profile<keyof typeof orderTools, Shop>> {
      const orders = shops.get(id)
      if (!orders)
        throw new Error('店铺不可用')

      return {
        resource: { orders },
        instructions: '调用一次 read_order 查询订单，按工具结果回答。',
        tools: ['read_order'],
        defaultModel: flash,
      }
    },
  })

  try {
    const east = await harness.createSession({ profileId: 'east' })
    const west = await harness.createSession({ profileId: 'west' })
    const prompt = '查询订单 1001 的状态。'

    assert.deepEqual(await Promise.all([
      query(east, prompt),
      query(west, prompt),
    ]), [
      { orderId: '1001', status: '已发货' },
      { orderId: '1001', status: '待付款' },
    ])
  }
  finally {
    await harness.close()
  }
}

async function main() {
  await projects()
  await orders()
  console.log('项目和订单隔离验收通过')
}

main().catch((error: unknown) => {
  console.error('验收失败', error instanceof Error
    ? error.name
    : 'UnknownError')
  process.exitCode = 1
})
