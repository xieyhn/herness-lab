import { bootProfile } from './bootstrap/boot.ts'
import { createUserMessage } from './message/user-message.ts'

async function main() {
  const ctx = await bootProfile('web')

  try {
    const message = createUserMessage('用一句话解释 Agent 的工具调用。')

    const answer = await ctx.llm.generateText({
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      messages: [message],
      maxTokens: 256,
      signal: AbortSignal.timeout(30_000),
    })

    console.log(answer)
  }
  finally {
    await ctx.fiber.dispose()
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error
    ? error.message
    : '模型调用失败')
  process.exitCode = 1
})
