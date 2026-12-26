import { buildModelContext } from './agent/model-context.ts'
import { bootProfile } from './bootstrap/boot.ts'

function reportError(error: unknown) {
  if (error instanceof Error)
    console.error(error.message)

  process.exitCode = 1
}

async function main() {
  const ctx = await bootProfile('web')

  try {
    const sessionId = 'request-demo'

    const first = await ctx.agents.create({
      sessionId,
      agentOptions: {
        provider: 'unregistered',
        model: 'deepseek-flash',
        maxTokens: 96,
      },
    })

    first.agent.send('什么是闭包？')
    await first.agent.whenIdle()
    await first.dispose()

    const { agent } = await ctx.agents.resume({
      resumeSessionId: sessionId,
    })

    agent.ctx.on('agent/error', ({ error }) => reportError(error))

    agent.model.select({
      provider: 'deepseek-official',
      model: 'deepseek-flash',
    })

    agent.send('请用一句话回答刚才的问题。')
    await agent.whenIdle()

    const events = await agent.session.readEvents()

    for (const event of events) {
      if (event.type === 'request/prepared') {
        const { messages } = buildModelContext(events, event.seq)

        console.dir({
          seq: event.seq,
          ...event.data,
          messages,
        }, { depth: null })
      }
      else if (event.type === 'request/failed' || event.type === 'turn/end') {
        console.log(event.type, event.data)
      }
      else if (event.type === 'assistant/message') {
        console.log(event.data.text)
      }
    }
  }
  finally {
    await ctx.fiber.dispose()
  }
}

main().catch(reportError)
