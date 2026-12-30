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

  const harness = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [flash],
    tools: orderTools,
    maxSteps: 2,

    async resolveProfile(id: string): Promise<Profile<'read_order', Shop>> {
      if (id !== 'east')
        throw new Error('店铺不可用')

      return {
        resource: { orders },
        instructions: '调用一次 read_order 查询订单，原样回答订单状态。',
        tools: ['read_order'],
        defaultModel: flash,
      }
    },
  })

  try {
    const session = await harness.createSession({
      profileId: 'east',
    })

    const turn = await session.runTurn('订单 1001 的状态是什么？', {
      signal: AbortSignal.timeout(60_000),
    })

    const [saved] = await harness.getTurns(session.id)

    assert.ok(saved)
    assert.equal(turn.reason, 'stop')

    const calls = saved.steps.flatMap(step => step.localCalls)

    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.toolName, 'read_order')
    assert.equal(calls[0]?.outcome, 'returned')
    assert.ok(saved.text.includes('已发货'))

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
