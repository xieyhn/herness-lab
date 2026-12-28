import { bootProfile } from './bootstrap/boot.ts'

async function main() {
  const ctx = await bootProfile('web')

  try {
    const controller = ctx.sessionController

    const agents = await Promise.all(['A', 'B', 'C'].map(async (name) => {
      const agent = await controller.create()

      controller.rename(agent, `并发演示 ${name}`)

      agent.ctx.on('session/event', (_, event) => {
        switch (event.type) {
          case 'request/queued':
            console.log(name, '排队')

            if (name === 'B')
              queueMicrotask(() => agent.stopGeneration())

            break

          case 'request/retry-scheduled':
            console.log(name, '等待重试', event.data.delayMs, 'ms')
            break

          case 'request/retry-started':
            console.log(name, '开始重试', event.data.retry)
            break

          case 'turn/end':
            console.log(name, event.data.reason)
            break
        }
      })

      return agent
    }))

    for (const agent of agents)
      agent.send('用一句话解释 SQLite。')

    await Promise.all(agents.map(agent => agent.whenIdle()))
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
