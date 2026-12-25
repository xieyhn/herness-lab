import type AgentRegistry from './plugins/agent.ts'
import assert from 'node:assert/strict'
import { boot } from './boot.ts'
import { readPatches } from './compose.ts'
import { loadProfile } from './profile.ts'

async function verifyMaintenance(agents: AgentRegistry) {
  const handle = await agents.create({
    sessionId: 'maintenance',
  })

  const { agent } = handle

  const release = Promise.withResolvers<void>()
  const order: string[] = []

  const work = agent.runMaintenance(async (signal) => {
    signal.addEventListener(
      'abort',
      () => order.push('abort'),
      { once: true },
    )

    await release.promise

    order.push('finished')
  })

  try {
    assert.throws(
      () => agent.runMaintenance(async () => 1),
      /已有任务正在执行/,
    )

    const closing = handle.dispose().then(
      () => order.push('disposed'),
    )

    assert.deepEqual(order, ['abort'])

    assert.equal(
      agents.get(agent.sessionId),
      agent,
    )

    release.resolve()

    await Promise.all([work, closing])

    assert.deepEqual(order, [
      'abort',
      'finished',
      'disposed',
    ])

    assert.equal(
      agents.get(agent.sessionId),
      undefined,
    )
  }
  finally {
    release.resolve()
  }
}

async function main() {
  const patches = loadProfile('web').layers.flatMap(
    layer => readPatches(layer.patchPath),
  )

  const ctx = await boot(patches)

  try {
    await verifyMaintenance(ctx.agents)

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
