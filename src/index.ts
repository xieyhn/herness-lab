import { restoreRequestContext } from './agent/model-context.ts'
import { bootProfile } from './bootstrap/boot.ts'

async function main() {
  const ctx = await bootProfile('web')

  try {
    const { agent } = await ctx.agents.create({
      sessionId: 'auto-compaction',
      agentOptions: {
        provider: 'deepseek-official',
        model: 'deepseek-flash',
        contextLimitTokens: 1500,
        headroomTokens: 128,
        maxTokens: 256,
        maxStepsPerTurn: 2,
        isToolVisible: name => name === 'read_package_dependencies',
        autoCompaction: {
          thresholdRatio: 0.6,
          retainTokens: 256,
        },
      },
    })

    let failure: unknown

    agent.ctx.on('agent/error', ({ error }) => {
      failure = error
    })

    agent.ctx.on('agent/assistant-stream', ({ text }) => {
      process.stdout.write(text)
    })

    async function ask(text: string) {
      agent.send(text)
      await agent.whenIdle()
      console.log()

      if (failure)
        throw failure
    }

    const notes = '例会记录已归档。'.repeat(80)
    const recent = '已完成需求核对。'.repeat(25)

    await ask(`项目代号是海棠，只允许用 pnpm。只回答“收到”。\n${notes}`)

    await ask(`当前任务编号是 TASK-42。只回答“收到”。\n${recent}`)

    await ask('请用工具读取 devDependencies，回答项目代号和 typescript 版本声明。')

    const events = await agent.session.readEvents()

    for (const event of events) {
      if (event.type === 'compaction/prepared')
        console.log('压缩至第', event.data.throughTurn, '轮', event.data.trigger)

      if (event.type === 'compaction/result')
        console.log('压缩结果', event.data.status)

      if (event.type === 'request/failed')
        console.log('请求失败', event.data.requestSeq, event.data.failure.kind)

      if (event.type !== 'request/prepared')
        continue

      const { turn, step, summarySeq, firstIncludedTurn, budget } = event.data
      const { messages } = restoreRequestContext(events, event)

      console.log(`[${turn}.${step}]`, {
        input: budget.estimatedInputTokens,
        summarySeq,
        firstIncludedTurn,
        roles: messages.map(message => message.role),
      })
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
