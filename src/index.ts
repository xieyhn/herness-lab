import { bootProfile } from './bootstrap/boot.ts'

async function main() {
  const ctx = await bootProfile('web')

  try {
    const { agent } = await ctx.agents.create({
      sessionId: 'context-budget',
      agentOptions: {
        provider: 'deepseek-official',
        model: 'deepseek-flash',
        contextLimitTokens: 400,
        headroomTokens: 128,
        maxTokens: 256,
        maxStepsPerTurn: 2,
        isToolVisible: name => name === 'read_package_dependencies',
      },
    })

    agent.ctx.on('session/event', (_, event) => {
      if (event.type === 'request/prepared') {
        const { turn, step, config, budget } = event.data

        console.log(`\n[${turn}.${step}] 预留输出 ${config.maxTokens}`, budget)
      }

      if (event.type === 'assistant/message' && event.data.usage) {
        const { totalTokens, outputTokens } = event.data.usage

        console.log(`\n实际输入 ${totalTokens - outputTokens}，输出 ${outputTokens}`)
      }

      if (event.type === 'request/failed')
        console.log('请求失败', event.data.failure.kind)
    })

    agent.ctx.on('agent/assistant-stream', ({ text }) => {
      process.stdout.write(text)
    })

    let failure: unknown

    agent.ctx.on('agent/error', ({ error }) => {
      failure = error
    })

    agent.send('请用工具读取 devDependencies，只回答 typescript 的版本声明。')

    await agent.whenIdle()

    if (failure)
      throw failure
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
