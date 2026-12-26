import { bootProfile } from './bootstrap/boot.ts'
import { createUserMessage } from './message/user-message.ts'

async function main() {
  const ctx = await bootProfile('web')

  try {
    const question = createUserMessage('用三句话解释异步生成器，并举一个例子。')

    const stream = ctx.llm.streamText({
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      systemPrompt: '你是一名 TypeScript 老师。',
      messages: [question],
      maxTokens: 256,
      signal: AbortSignal.timeout(30_000),
    })

    let displayedText = ''
    let deltaCount = 0

    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') {
        deltaCount += 1
        displayedText += chunk.text
        process.stdout.write(chunk.text)
        continue
      }

      const { text, finishReason, usage } = chunk.result

      console.log('\n', {
        deltaCount,
        sameText: displayedText === text,
        finishReason,
        usage,
      })
    }
  }
  finally {
    await ctx.fiber.dispose()
  }
}

main().catch((error) => {
  const message = error instanceof Error
    ? error.message
    : '流式请求失败'

  console.error(message)
  process.exitCode = 1
})
