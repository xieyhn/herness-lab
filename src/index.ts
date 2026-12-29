import { deepSeek } from '@ai-sdk/deepseek'
import { createProjectAgent } from './project-agent.ts'

async function main() {
  const agent = createProjectAgent({
    model: deepSeek('deepseek-flash'),
    cwd: process.cwd(),
  })

  const closeEarly = process.argv.includes('--close')

  try {
    const controller = new AbortController()

    const first = await agent.run('用两句话解释 TypeScript 的作用。', {
      signal: controller.signal,
      onText: () => controller.abort(),
    })

    console.log('第一次运行', first.reason)

    const pending = agent.run('请查询当前项目是否声明了 typecheck 脚本。')

    if (closeEarly)
      await agent.close()

    const second = await pending

    console.log('第二次运行', second.reason, second.text)

    if (first.reason !== 'aborted' || second.reason !== (closeEarly ? 'aborted' : 'stop'))
      process.exitCode = 1
  }
  finally {
    await agent.close()
  }
}

main().catch(() => {
  console.error('Agent 运行异常')
  process.exitCode = 1
})
