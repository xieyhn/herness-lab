import type AgentRegistry from './plugins/agent.ts'
import assert from 'node:assert/strict'
import { boot } from './boot.ts'
import { readPatches } from './compose.ts'
import { loadProfile } from './profile.ts'

async function verifyResume(agents: AgentRegistry) {
  const sessionId = 'resume-lab'

  const selection = {
    provider: 'lab',
    model: 'model-a',
  }

  const first = await agents.create({ sessionId })
  first.agent.model.select(selection)

  const original = first.agent.session
  const previousSeq = original.seq

  await first.dispose()

  // 重新打开已有会话
  const { agent } = await agents.resume({
    resumeSessionId: sessionId,
  })

  assert.notEqual(agent.session, original)
  assert.equal(agent.session.id, sessionId)

  // 从历史恢复模型选择
  assert.deepEqual(agent.model.current(), selection)

  // 验证恢复标记
  assert.equal(original.seq, previousSeq)
  assert.equal(agent.session.seq, previousSeq + 1)

  const events = await agent.session.readEvents()

  assert.equal(
    events.at(-1)?.type,
    'session/end-seed',
  )
}

async function main() {
  const patches = loadProfile('web').layers.flatMap(
    layer => readPatches(layer.patchPath),
  )

  const ctx = await boot(patches)

  try {
    await verifyResume(ctx.agents)

    console.log('验证通过')
  }
  finally {
    await ctx.fiber.dispose()
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
