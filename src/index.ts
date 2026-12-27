import { randomUUID } from 'node:crypto'
import { bootProfile } from './bootstrap/boot.ts'

async function main() {
  const resumeSessionId = process.argv[2]
  const ctx = await bootProfile('web')

  try {
    const { agent } = resumeSessionId
      ? await ctx.agents.resume({ resumeSessionId })
      : await ctx.agents.create({
          sessionId: randomUUID(),
          agentOptions: {
            provider: 'deepseek-official',
            model: 'deepseek-flash',
          },
        })

    console.log('会话 ID', agent.sessionId)
    console.log('已有轮次', ctx.agents.turnBoundaryOf(agent.session).lastTurn)
    console.log('当前模型', agent.model.current()?.model)

    let failure: unknown

    agent.ctx.on('agent/error', ({ error }) => {
      failure = error
    })

    agent.ctx.on('agent/assistant-stream', ({ text }) => {
      process.stdout.write(text)
    })

    agent.send(resumeSessionId
      ? '之前告诉你的项目代号是什么？只回答代号。'
      : '项目代号是海棠，请记住。只回答收到。')

    await agent.whenIdle()

    console.log()

    if (failure)
      throw failure

    console.log('继续会话', `pnpm start ${agent.sessionId}`)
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
