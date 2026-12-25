import type { Context } from '@deepseek-ai/cordis'
import assert from 'node:assert/strict'
import { boot } from './boot.ts'
import { readPatches } from './compose.ts'
import { loadProfile } from './profile.ts'
import { createUserMessage } from './user-message.ts'

async function verifyAgentScope(ctx: Context) {
  const globalEvents: string[] = []
  const localEvents: string[] = []

  ctx.on('agent/inbox/inserted', ({ agent }) => {
    globalEvents.push(agent.sessionId)
  })

  const handleA = await ctx.agents.create({ sessionId: 'A' })
  const handleB = await ctx.agents.create({ sessionId: 'B' })

  handleA.agent.ctx.on('agent/inbox/inserted', ({ agent }) => {
    localEvents.push(agent.sessionId)
  })

  handleA.agent.ctx.effect(() => () => {
    localEvents.push('cleanup')
  })

  handleA.agent.inbox.append('next-turn', createUserMessage('给 A'))
  handleB.agent.inbox.append('next-turn', createUserMessage('给 B'))

  assert.deepEqual(globalEvents, ['A', 'B'])
  assert.deepEqual(localEvents, ['A'])

  await handleA.dispose()

  assert.deepEqual(localEvents, ['A', 'cleanup'])

  await handleB.dispose()
}
async function main() {
  const patches = loadProfile('web').layers.flatMap(
    layer => readPatches(layer.patchPath),
  )

  const ctx = await boot(patches)

  try {
    await verifyAgentScope(ctx)

    console.log('Agent 作用域验证通过')
  }
  finally {
    await ctx.fiber.dispose()
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
