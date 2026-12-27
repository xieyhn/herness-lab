import { restoreRequestContext } from './agent/model-context.ts'
import { bootProfile } from './bootstrap/boot.ts'
import { createReadDependenciesTool } from './tools/read-dependencies.ts'
import { readToolResult } from './tools/read-tool-result.ts'

async function main() {
  const ctx = await bootProfile('web')

  try {
    const url = new URL('../node_modules/eslint/package.json', import.meta.url)
    const dependencies = createReadDependenciesTool(url)

    ctx.tools.register({
      ...dependencies,
      schema: {
        ...dependencies.schema,
        name: 'read_eslint_dependencies',
        description: '读取已安装的 ESLint 包自身的依赖分组。',
      },
    })

    ctx.tools.register(readToolResult)

    const { agent } = await ctx.agents.create({
      sessionId: 'prune-history',
      agentOptions: {
        provider: 'deepseek-official',
        model: 'deepseek-flash',
        contextLimitTokens: 1500,
        headroomTokens: 128,
        maxTokens: 256,

        toolResultPageChars: 256,

        autoCompaction: {
          thresholdRatio: 0.5,
          retainTokens: 16,
          pruneKeepChars: 48,
        },

        isToolVisible: name => [
          'read_eslint_dependencies',
          'read_tool_result',
        ].includes(name),
      },
    })

    let failure: unknown

    agent.ctx.on('agent/error', ({ error }) => {
      failure = error
    })

    agent.ctx.on('agent/assistant-stream', ({ text }) => {
      process.stdout.write(text)
    })

    for (const question of [
      '请读取 ESLint 自身的 devDependencies，查找 chai 的版本声明。若首屏没有，请用 read_tool_result 继续读，找到后只回答版本。',
      '刚才查到的版本声明是什么？直接回答，不调用工具。',
    ]) {
      agent.send(question)
      await agent.whenIdle()
      console.log()

      if (failure)
        throw failure
    }

    const events = await agent.session.readEvents()

    for (const event of events) {
      if (event.type === 'compaction/prune')
        console.log('裁剪前', event.data.inputTokensBefore, '裁剪条数', event.data.replacements.length)

      if (event.type === 'compaction/prepared')
        console.log('准备摘要', event.data.trigger)

      if (event.type !== 'request/prepared')
        continue

      const { turn, step, budget } = event.data
      const { messages } = restoreRequestContext(events, event)

      const toolChars = messages
        .filter(message => message.role === 'tool')
        .map(message => JSON.stringify(message.content).length)

      console.log(`T${turn} S${step}`, '输入估算', budget.estimatedInputTokens, '工具消息长度', toolChars)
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
