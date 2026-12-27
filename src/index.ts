import { compactHistory } from './agent/compact-history.ts'
import { restoreRequestContext } from './agent/model-context.ts'
import { bootProfile } from './bootstrap/boot.ts'

async function main() {
  const ctx = await bootProfile('web')

  try {
    const { agent } = await ctx.agents.create({
      sessionId: 'manual-compaction',
      agentOptions: {
        provider: 'deepseek-official',
        model: 'deepseek-flash',
        maxTokens: 256,
        maxStepsPerTurn: 1,
        isToolVisible: () => false,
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

    const notes = '例会记录已归档。'.repeat(100)

    await ask(`项目代号是海棠，只允许用 pnpm。只回答“收到”。\n${notes}`)

    const result = await compactHistory(agent)

    if (result?.status === 'failed')
      throw result.error

    if (result?.status !== 'applied')
      throw new Error(`未应用摘要，原因是 ${result?.status ?? '没有新消息'}`)

    console.log('摘要用量', result.usage.totalTokens)
    console.log(result.message.content[0]?.text)

    await ask('之前的项目代号是什么？允许使用哪个包管理器？')

    const events = await agent.session.readEvents()

    for (const event of events) {
      if (event.type !== 'request/prepared')
        continue

      const { messages } = restoreRequestContext(events, event)
      const hasNotes = JSON.stringify(messages).includes(notes)

      console.log(`第 ${event.data.turn} 轮`, {
        summarySeq: event.data.summarySeq,
        hasNotes,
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
