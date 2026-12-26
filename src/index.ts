import { buildModelContext } from './agent/model-context.ts'
import { bootProfile } from './bootstrap/boot.ts'

async function main() {
  const ctx = await bootProfile('web')

  try {
    let activeFile: string | undefined

    const { agent } = await ctx.agents.create({
      sessionId: 'dynamic-prompt',
      agentOptions: {
        provider: 'deepseek-official',
        model: 'deepseek-flash',
        maxStepsPerTurn: 1,
        getActiveFile: () => activeFile,
      },
    })

    let failure: unknown

    agent.ctx.on('agent/error', ({ error }) => {
      failure = error
    })

    agent.ctx.on('agent/assistant-stream', ({ text }) => {
      process.stdout.write(text)
    })

    const files = [
      'src/agent/types.ts',
      'src/agent/types.ts',
      'src/tools/types.ts',
    ]

    for (const file of files) {
      activeFile = file

      agent.send('请只回答项目名、当前文件的相对路径和 Node.js 版本，不调用工具。')

      await agent.whenIdle()
      console.log()

      if (failure)
        throw failure
    }

    const history = await agent.session.readEvents()

    for (const event of history) {
      if (event.type === 'system/message')
        console.log(`[写入系统提示词 #${event.seq}]`)

      if (event.type === 'request/prepared') {
        const { systemPrompt } = buildModelContext(history, event.seq)

        console.log(`[第 ${event.data.turn} 轮 · 第 ${event.data.step} 步]\n${systemPrompt}`)
      }
    }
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
