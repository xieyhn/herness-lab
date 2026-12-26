import { bootProfile } from './bootstrap/boot.ts'

async function main() {
  const ctx = await bootProfile('web')

  try {
    const visibleTools = new Set<string>()

    const { agent } = await ctx.agents.create({
      sessionId: 'tool-visibility',
      agentOptions: {
        provider: 'deepseek-official',
        model: 'deepseek-flash',
        maxStepsPerTurn: 2,
        isToolVisible: name => visibleTools.has(name),
      },
    })

    let failure: unknown

    agent.ctx.on('agent/error', ({ error }) => {
      failure = error
    })

    agent.ctx.on('session/event', (_, event) => {
      if (event.type === 'request/prepared') {
        const { turn, step, config } = event.data
        const names = config.tools.map(tool => tool.name)

        console.log(`\n[${turn}.${step}] 可用工具 ${names.join('、') || '无'}`)
      }

      if (event.type === 'tool/result') {
        const { outcome } = event.data.result

        console.log(`\n[工具结果] ${outcome.ok ? '成功' : outcome.error}`)
      }
    })

    agent.ctx.on('agent/assistant-stream', ({ text }) => {
      process.stdout.write(text)
    })

    async function ask() {
      agent.send('请核实项目 devDependencies 中 typescript 的版本声明。本轮已有结果就直接回答，无法读取就说无法核实。')

      await agent.whenIdle()
      console.log()

      if (failure)
        throw failure
    }

    await ask()

    visibleTools.add('read_package_dependencies')

    await ask()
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
