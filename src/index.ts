import { bootProfile } from './bootstrap/boot.ts'
import { LlmError } from './llm/error.ts'
import { createUserMessage } from './message/user-message.ts'

async function main() {
  const ctx = await bootProfile('web')

  try {
    const message = createUserMessage('用一句话解释 Agent 的工具调用。')

    const result = await ctx.llm.generateText({
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      messages: [message],
      maxTokens: 256,
      signal: AbortSignal.timeout(30_000),
    })

    console.log(result.text)
    console.log(result.finishReason, result.usage)

    if (result.finishReason === 'max-tokens')
      console.warn('回答已达到输出上限，以上内容可能不完整。')
  }
  finally {
    await ctx.fiber.dispose()
  }
}

main().catch((error: unknown) => {
  if (error instanceof LlmError)
    console.error(error.message, error.failure)
  else if (error instanceof Error)
    console.error(error.message)
  else
    console.error('模型调用失败')

  process.exitCode = 1
})
