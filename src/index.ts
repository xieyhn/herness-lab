import { buildModelContext } from './agent/model-context.ts'
import { bootProfile } from './bootstrap/boot.ts'
import { createUserMessage } from './message/user-message.ts'

async function main() {
  const ctx = await bootProfile('web')

  try {
    const { agent } = await ctx.agents.create({
      sessionId: 'context-demo',
    })

    const { session, inbox } = agent
    const systemPrompt = agent.getPersonaPrefix()

    session.append({
      type: 'system/message',
      data: { content: systemPrompt },
    })

    // 预置上一轮对话。
    session.append({
      type: 'user/message',
      data: createUserMessage('项目代号是青松-41。'),
    })

    session.append({
      type: 'assistant/message',
      data: { content: '记住了。' },
    })

    // 本轮已经记录的用户输入。
    session.append({
      type: 'user/message',
      data: createUserMessage('当前的项目代号是什么？请只回答代号。'),
    })

    // 等待下一轮处理的消息。
    inbox.append(
      'next-turn',
      createUserMessage('把项目代号改成紫竹-73。'),
    )

    const context = buildModelContext(await session.readEvents())

    console.dir(context, { depth: null })

    const result = await ctx.llm.generateText({
      ...context,
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      maxTokens: 64,
      signal: AbortSignal.timeout(30_000),
    })

    console.log(result.finishReason, result.text)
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
