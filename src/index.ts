import type { Profile } from './harness.ts'
import type { Shop } from './tools/orders.ts'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createHarness } from './harness.ts'
import { flash } from './models.ts'
import { createSqliteSessionCatalog } from './storage/sqlite-catalog.ts'
import { orderTools } from './tools/orders.ts'

async function main() {
  using db = new DatabaseSync(':memory:')

  const orders = new Map<string, string>()

  orders.set('1001', '已发货')
  orders.set('1002', '待付款')

  const harness = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [flash],
    tools: orderTools,
    maxSteps: 3,
    maxConcurrentTools: 2,

    async resolveProfile(id: string): Promise<Profile<'read_order', Shop>> {
      if (id !== 'east')
        throw new Error('店铺不可用')

      return {
        resource: { orders },
        instructions: '请在同一步对每个订单各调用一次 read_order，收到结果后逐行列出订单号和原始状态。',
        tools: ['read_order'],
        defaultModel: flash,
      }
    },
  })

  try {
    const session = await harness.createSession({
      profileId: 'east',
    })

    const turn = await session.runTurn('查询订单 1001 和 1002 的状态。', {
      signal: AbortSignal.timeout(60_000),
    })

    const [saved] = await harness.getTurns(session.id)

    assert.ok(saved)
    assert.equal(turn.reason, 'stop')

    const calls = saved.steps.flatMap(step => step.localCalls)

    assert.equal(calls.length, 2)

    assert.ok(calls.every(c => c.toolName === 'read_order' && c.outcome === 'returned'))

    const lines = saved.text.split('\n')

    for (const [orderId, status] of orders)
      assert.ok(lines.some(line => line.includes(orderId) && line.includes(status)))

    console.log('每步本地调用数', saved.steps.map(step => step.localCalls.length))
    console.log('用户提问', saved.userMessage.content)
    console.log('模型回答', saved.text)
    console.log('Token', saved.steps.reduce((sum, step) => sum + (step.usage?.totalTokens ?? 0), 0))
  }
  finally {
    await harness.close()
  }
}

main().catch((error: unknown) => {
  const kind = error instanceof Error
    ? error.name
    : 'UnknownError'

  console.error('验收失败', kind)
  process.exitCode = 1
})
