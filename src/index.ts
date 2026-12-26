import { bootProfile } from './bootstrap/boot.ts'

async function main() {
  const ctx = await bootProfile('web')

  try {
    const { agent } = await ctx.agents.create({
      sessionId: 'stream-demo',
      agentOptions: {
        provider: 'deepseek-official',
        model: 'deepseek-flash',
        maxTokens: 256,
      },
    })

    let displayedText = ''
    let runError: unknown

    agent.ctx.on('agent/assistant-stream', ({ text }) => {
      displayedText += text
      process.stdout.write(text)
    })

    agent.ctx.on('agent/error', ({ error }) => {
      runError = error
    })

    agent.send('用三句话解释异步生成器，并举一个例子。')

    await agent.whenIdle()
    console.log()

    if (runError !== undefined)
      throw runError

    const history = await agent.session.readEvents()
    const replies = history.filter(event => event.type === 'assistant/message')
    const [reply] = replies

    if (!reply || replies.length !== 1)
      throw new Error(`本轮应有一条回答，实际有 ${replies.length} 条`)

    console.log({
      replyCount: replies.length,
      sameText: displayedText === reply.data.text,
      finishReason: reply.data.finishReason,
      usage: reply.data.usage,
    })
  }
  finally {
    await ctx.fiber.dispose()
  }
}

main().catch((error) => {
  const message = error instanceof Error
    ? error.message
    : 'Agent 运行失败'

  console.error(message)
  process.exitCode = 1
})
