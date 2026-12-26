import { bootProfile } from './bootstrap/boot.ts'
import { runTerminalChat } from './terminal/chat.ts'

async function main() {
  const ctx = await bootProfile('web')

  try {
    const { agent } = await ctx.agents.create({
      sessionId: 'tool-scheduling',
      agentOptions: {
        provider: 'deepseek-official',
        model: 'deepseek-flash',
        maxTokens: 1024,
        maxStepsPerTurn: 3,
        maxParallelToolCalls: 2,
      },
    })

    await runTerminalChat(agent)
  }
  finally {
    await ctx.fiber.dispose()
  }
}

main().catch((error) => {
  const message = error instanceof Error
    ? error.message
    : '终端会话启动失败'

  console.error(message)
  process.exitCode = 1
})
