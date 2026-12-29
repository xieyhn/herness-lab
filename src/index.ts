import { deepSeek } from '@ai-sdk/deepseek'
import { createProjectAgent } from './project-agent.ts'

async function main() {
  const agent = createProjectAgent({
    model: deepSeek('deepseek-flash'),
    cwd: process.cwd(),
  })

  try {
    const sessionA = agent.createSession()
    const sessionB = agent.createSession()

    const first = await sessionA.run(
      '工单编号为 LAB-17。请查询 devDependencies 中 typescript 的版本声明，查到后只回复“已记录”，不要复述版本。',
    )

    console.log('A 首轮', first.reason, first.steps.map(step => step.finishReason), first.text)

    if (first.reason !== 'stop') {
      process.exitCode = 1
      return
    }

    const question = '上一轮的工单编号和查到的版本是什么？只根据历史回答，不要重新查询。没有记录就说“没有记录”。'

    const [a, b] = await Promise.all([
      sessionA.run(question),
      sessionB.run(question),
    ])

    console.table({
      A: {
        turns: sessionA.getTurns().length,
        input: a.steps[0]?.inputCount,
        steps: a.steps.length,
        answer: a.text,
      },
      B: {
        turns: sessionB.getTurns().length,
        input: b.steps[0]?.inputCount,
        steps: b.steps.length,
        answer: b.text,
      },
    })

    if (a.reason !== 'stop' || b.reason !== 'stop')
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
