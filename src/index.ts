import type AgentRegistry from './plugins/agent.ts'
import assert from 'node:assert/strict'
import { boot } from './boot.ts'
import { readPatches } from './compose.ts'
import { loadProfile } from './profile.ts'
import { createUserMessage } from './user-message.ts'

async function verifyInterruptedResume(
  agents: AgentRegistry,
  interruption: 'before-step' | 'during-step',
) {
  const stepStarted = interruption === 'during-step'

  const first = await agents.create({
    sessionId: interruption,
  })

  const { session, inbox } = first.agent

  const task = createUserMessage('检查登录流程')
  const later = createUserMessage('检查注册流程')
  const turn = 1

  inbox.append('next-turn', task)

  session.append({
    type: 'turn/start',
    data: { turn },
  })

  inbox.claim('next-turn', turn)

  if (stepStarted) {
    session.append({
      type: 'step/start',
      data: { turn, step: 1 },
    })
  }

  inbox.append('next-turn', later)

  // 保留未正常结束的历史
  const previousSeq = session.seq

  await first.dispose()

  const { agent } = await agents.resume({
    resumeSessionId: interruption,
  })

  const events = await agent.session.readEvents()

  const added = events
    .slice(previousSeq)
    .map(event => event.type)

  if (stepStarted) {
    assert.deepEqual(agent.inbox.nextTurn, [later])

    assert.deepEqual(added, [
      'step/end',
      'turn/end',
      'session/end-seed',
    ])
  }
  else {
    assert.deepEqual(agent.inbox.nextTurn, [task, later])

    assert.deepEqual(added, [
      'turn/end',
      'session/end-seed',
      'agent/inbox/spliced',
    ])
  }
}

async function main() {
  const patches = loadProfile('web').layers.flatMap(
    layer => readPatches(layer.patchPath),
  )

  const ctx = await boot(patches)

  try {
    await verifyInterruptedResume(ctx.agents, 'before-step')
    await verifyInterruptedResume(ctx.agents, 'during-step')

    console.log('中断会话恢复验证通过')
  }
  finally {
    await ctx.fiber.dispose()
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
