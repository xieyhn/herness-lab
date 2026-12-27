import { restoreRequestContext } from './agent/model-context.ts'
import { bootProfile } from './bootstrap/boot.ts'

async function main() {
  const ctx = await bootProfile('web')

  try {
    const { agent } = await ctx.agents.create({
      sessionId: 'trim-history',
      agentOptions: {
        provider: 'deepseek-official',
        model: 'deepseek-flash',
        contextLimitTokens: 1200,
        headroomTokens: 128,
        maxTokens: 256,
        maxStepsPerTurn: 2,
        isToolVisible: name => name === 'read_package_dependencies',
      },
    })

    let failure: unknown

    agent.ctx.on('agent/error', ({ error }) => {
      failure = error
    })

    async function ask(text: string) {
      agent.send(text)
      await agent.whenIdle()

      if (failure)
        throw failure
    }

    const notes = '旧的项目记录。'.repeat(120)

    await ask(`阅读以下记录，只回答“收到”。\n${notes}`)

    await ask('请用工具读取 devDependencies，只回答 typescript 的版本声明。')

    const events = await agent.session.readEvents()

    for (const event of events) {
      if (event.type !== 'request/prepared')
        continue

      const { turn, step, firstIncludedTurn, budget } = event.data
      const { systemPrompt, messages } = restoreRequestContext(events, event)

      console.log(`[${turn}.${step}]`, {
        firstIncludedTurn,
        remaining: budget.remainingInputTokens,
        hasSystemPrompt: Boolean(systemPrompt),
        roles: messages.map(message => message.role),
      })
    }

    console.log('Session 用户消息数', events.filter(e => e.type === 'user/message').length)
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
