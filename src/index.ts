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
      sessionId: 'long-tool-result',
      agentOptions: {
        provider: 'deepseek-official',
        model: 'deepseek-flash',
        contextLimitTokens: 1200,
        headroomTokens: 128,
        maxTokens: 256,
        maxStepsPerTurn: 4,
        toolResultPageChars: 256,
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

    agent.ctx.on('session/event', (_, event) => {
      if (event.type === 'tool/call')
        console.log('调用', event.data.call.name, event.data.call.input)

      if (event.type === 'tool/result' && event.data.preview) {
        const { totalChars, nextOffset } = event.data.preview

        console.log('原始字符数', totalChars, '下一页起点', nextOffset)
      }

      if (event.type === 'request/prepared')
        console.log('本步估算输入', event.data.budget.estimatedInputTokens)
    })

    agent.ctx.on('agent/assistant-stream', ({ text }) => {
      process.stdout.write(text)
    })

    agent.send(
      '请读取 ESLint 自身的 devDependencies，查找 chai 的版本声明。若首屏没有，请用 read_tool_result 继续读，找到后只回答版本。',
    )

    await agent.whenIdle()

    console.log()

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
