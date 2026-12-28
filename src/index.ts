import { bootProfile } from './bootstrap/boot.ts'
import { runTerminalChat } from './terminal/chat.ts'
import { selectSession } from './terminal/select-session.ts'

async function main() {
  const ctx = await bootProfile('web')

  try {
    const sessionId = process.argv[2]
    const controller = ctx.sessionController

    const agent = sessionId
      ? await controller.resolveAgent(sessionId)
      : await selectSession(controller)

    if (!agent)
      return

    console.log('当前会话', agent.sessionId)

    await runTerminalChat(agent, controller)
  }
  finally {
    await ctx.fiber.dispose()
  }
}

main().catch((error) => {
  const message = error instanceof Error
    ? error.message
    : '执行失败'

  console.error(message)
  process.exitCode = 1
})
