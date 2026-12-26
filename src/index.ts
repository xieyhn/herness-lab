import { bootProfile } from './bootstrap/boot.ts'

function reportError(error: unknown) {
  const message = error instanceof Error
    ? error.message
    : 'Agent 运行失败'

  console.error(message)
  process.exitCode = 1
}

async function main() {
  const ctx = await bootProfile('web')

  try {
    const { agent } = await ctx.agents.create({
      sessionId: 'stop-demo',
      agentOptions: {
        provider: 'deepseek-official',
        model: 'deepseek-flash',
        maxTokens: 1024,
      },
    })

    let displayedText = ''

    agent.ctx.on('agent/assistant-stream', ({ text }) => {
      displayedText += text
      process.stdout.write(text)
    })

    agent.ctx.on('agent/error', ({ error }) => reportError(error))

    const stopOnEnter = () => agent.stopGeneration()

    console.log('看到正文后，按回车停止生成。')
    process.stdin.once('data', stopOnEnter)

    try {
      agent.send('分十段讲解 Node.js 事件循环，每段举一个例子。')
      await agent.whenIdle()
    }
    finally {
      process.stdin.off('data', stopOnEnter)
      process.stdin.pause()
    }

    const history = await agent.session.readEvents()
    const reply = history.find(event => event.type === 'assistant/message')
    const end = history.find(event => event.type === 'turn/end')

    console.log('\n', {
      turnReason: end?.data.reason,
      finishReason: reply?.data.finishReason,
      sameText: (reply?.data.text ?? '') === displayedText,
      usage: reply?.data.usage,
    })

    if (reply?.data.finishReason === 'aborted') {
      agent.send('用一句话概括你刚才已经讲到的内容。')
      await agent.whenIdle()
      console.log()
    }
  }
  finally {
    await ctx.fiber.dispose()
  }
}

main().catch(reportError)
