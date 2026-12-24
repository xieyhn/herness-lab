import type { Agent } from './plugins/agent.ts'
import assert from 'node:assert/strict'
import { boot } from './boot.ts'
import { readPatches } from './compose.ts'
import { loadProfile } from './profile.ts'
import { createUserMessage } from './user-message.ts'

function verifyInbox({ session, inbox }: Agent) {
  const turn = 1
  const step = { turn, step: 1 }

  // 验证新 Turn 的消息领取规则
  const task = createUserMessage('检查登录流程')
  const hint = createUserMessage('优先检查验证码')
  const followup = createUserMessage('再检查注册流程')

  inbox.append('next-turn', task)
  inbox.append('next-turn', followup)
  inbox.append('next-step', hint)

  session.append({
    type: 'turn/start',
    data: { turn },
  })

  const batch = inbox.claim('next-turn', turn)

  assert.deepEqual(batch, [hint, task])
  assert.deepEqual(inbox.nextTurn, [followup])

  // 验证 Step 开始后确认领取
  session.append({ type: 'step/start', data: step })

  for (const message of batch)
    session.append({ type: 'user/message', data: message })

  const guidance = createUserMessage('只看短信验证码')

  inbox.append('next-step', guidance)

  session.append({ type: 'step/end', data: step })

  // 验证同一 Turn 后续 Step 的领取规则
  const nextBatch = inbox.claim('next-step', turn)

  assert.deepEqual(nextBatch, [guidance])
  assert.deepEqual(inbox.nextStep, [])

  // 模拟第二个 Step 准备失败
  inbox.returnClaims()

  session.append({
    type: 'turn/end',
    data: { turn, reason: 'error' },
  })

  assert.deepEqual(inbox.nextTurn, [guidance, followup])
}

async function main() {
  const patches = loadProfile('web').layers.flatMap(
    layer => readPatches(layer.patchPath),
  )

  const ctx = await boot(patches)

  try {
    const { agent } = await ctx.agents.create({
      sessionId: 'inbox',
    })

    verifyInbox(agent)

    console.log('Inbox 领取、确认和退回验证通过')
  }
  finally {
    await ctx.fiber.dispose()
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
