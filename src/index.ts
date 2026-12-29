import { deepSeek } from '@ai-sdk/deepseek'
import { createProjectAgent } from './project-agent.ts'

async function main() {
  const limited = process.argv.includes('--limit')

  const agent = createProjectAgent({
    model: deepSeek('deepseek-flash'),
    cwd: process.cwd(),
    maxSteps: limited ? 1 : 3,
  })

  try {
    const session = agent.createSession()

    const first = session.start('查询 devDependencies 中 typescript 的版本声明。')

    const extra = first.steer('也请查询 typecheck 脚本是否存在，一起回答。')

    const next = limited
      ? undefined
      : session.run('用一句话总结上一轮的查询结果。')

    const [turn, delivery, summary] = await Promise.all([
      first.result,
      extra,
      next,
    ])

    console.log('补充消息', delivery)
    console.log('第一轮', turn.reason, turn.text)

    if (summary)
      console.log('第二轮', summary.reason, summary.text)

    console.log('总轮数', session.getTurns().length)
    console.log('迟到的补充', await first.steer('只列出版本号。'))

    if (turn.reason !== (limited ? 'step-limit' : 'stop') || (summary && summary.reason !== 'stop'))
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
