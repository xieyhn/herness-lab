import { bootProfile } from './bootstrap/boot.ts'
import { LlmError } from './llm/error.ts'

function reportError(error: unknown) {
  if (error instanceof LlmError)
    console.error(error.message, error.failure)
  else if (error instanceof Error)
    console.error(error.message)
  else
    console.error('Agent 运行失败')

  process.exitCode = 1
}

async function main() {
  const ctx = await bootProfile('web')

  try {
    const { agent } = await ctx.agents.create({
      sessionId: 'driver-demo',
      agentOptions: {
        provider: 'deepseek-official',
        model: 'deepseek-flash',
        maxTokens: 96,
      },
    })

    agent.ctx.on('agent/error', ({ error }) => reportError(error))

    agent.send('用一句话解释闭包。')

    agent.send('请改用生活中的例子。', {
      target: 'next-step',
    })

    agent.send('再用一句话解释事件循环。')

    console.log(agent.status)

    await agent.whenIdle()

    for (const event of await agent.session.readEvents()) {
      if (event.type === 'step/start' || event.type === 'turn/end')
        console.log(event.type, event.data)

      if (event.type === 'assistant/message')
        console.log(event.data.text)
    }

    console.log(agent.status)
  }
  finally {
    await ctx.fiber.dispose()
  }
}

main().catch(reportError)
