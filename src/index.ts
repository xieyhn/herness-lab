import type { Context } from '@deepseek-ai/cordis'
import assert from 'node:assert/strict'
import { boot } from './boot.ts'
import { readPatches } from './compose.ts'
import { loadProfile } from './profile.ts'

async function verifyAgentLifecycle(ctx: Context) {
  const order: string[] = []
  const sessionId = 'lifecycle'

  ctx.on('agent/created', async ({ agent, source, signal }) => {
    assert.equal(ctx.agents.get(sessionId), agent)

    await agent.session.readEvents()

    signal.throwIfAborted()

    order.push(source)

    if (source === 'resume')
      throw new Error('拒绝恢复')

    return undefined
  })

  ctx.on('agent/created', () => {
    order.push('second')

    return undefined
  })

  ctx.on('agent/disposed', ({ agent }) => {
    const active = ctx.agents.get(agent.sessionId)

    order.push(active ? 'still-live' : 'disposed')
  })

  const handle = await ctx.agents.create({ sessionId })

  order.push('returned')

  await handle.dispose()

  await assert.rejects(
    ctx.agents.resume({ resumeSessionId: sessionId }),
    /拒绝恢复/,
  )

  assert.deepEqual(order, [
    'startup',
    'second',
    'returned',
    'disposed',
    'resume',
    'disposed',
  ])

  assert.equal(ctx.sessions.get(sessionId), undefined)
}

async function main() {
  const patches = loadProfile('web').layers.flatMap(
    layer => readPatches(layer.patchPath),
  )

  const ctx = await boot(patches)

  try {
    await verifyAgentLifecycle(ctx)

    console.log('维护任务互斥与关闭顺序验证通过')
  }
  finally {
    await ctx.fiber.dispose()
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
