import type { Agent } from './plugins/agent.ts'
import assert from 'node:assert/strict'
import { boot } from './boot.ts'
import { readPatches } from './compose.ts'
import { loadProfile } from './profile.ts'
import { createUserMessage } from './user-message.ts'

function verifyInboxCancellation({ session, inbox }: Agent) {
  const turn = 1

  const task = createUserMessage('检查登录流程')
  const queued = createUserMessage('检查注册流程')
  const withdrawn = createUserMessage('检查支付流程')
  const hint = createUserMessage('优先检查验证码')

  inbox.append('next-turn', task)
  inbox.append('next-turn', queued)
  inbox.append('next-turn', withdrawn)

  session.append({
    type: 'turn/start',
    data: { turn },
  })

  inbox.claim('next-turn', turn)
  inbox.append('next-step', hint)

  // 撤回排队中的消息
  assert.equal(inbox.remove(withdrawn.id), true)

  // 已领取的消息无法通过 remove 撤回
  assert.equal(inbox.remove(task.id), false)

  assert.deepEqual(inbox.nextTurn, [queued])

  // 用户清空全部消息
  inbox.clear()

  // 模拟取消后的异常处理
  inbox.returnClaims()

  assert.deepEqual(inbox.nextStep, [])
  assert.deepEqual(inbox.nextTurn, [])

  session.append({
    type: 'turn/end',
    data: {
      turn,
      reason: 'aborted',
    },
  })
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

    verifyInboxCancellation(agent)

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
