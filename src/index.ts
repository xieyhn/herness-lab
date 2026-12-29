import { mkdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { deepSeek } from '@ai-sdk/deepseek'
import { createSessionStore, IncompleteTurnError } from './agent/store.ts'
import { createProjectAgent } from './project-agent.ts'

async function main() {
  mkdirSync('.harness-lab', { recursive: true })

  const db = new DatabaseSync('.harness-lab/sessions.sqlite')

  const agent = createProjectAgent({
    model: deepSeek('deepseek-flash'),
    cwd: process.cwd(),
  })

  try {
    const session = agent.createSession(
      createSessionStore(db, 'lab-17'),
    )

    const count = session.getTurns().length

    console.log('恢复的轮数', count)

    const prompt = count === 0
      ? '查询 devDependencies 中 typescript 的版本声明，查到后只回复“已记录”。'
      : '只根据之前的工具结果回答 TypeScript 的版本，不要重新查询。'

    const turn = await session.run(prompt)

    console.log(
      turn.reason,
      turn.steps.map(step => step.finishReason),
      turn.text,
    )

    if (turn.reason !== 'stop')
      process.exitCode = 1
  }
  finally {
    await agent.close()
    db.close()
  }
}

main().catch((error: unknown) => {
  const message = error instanceof IncompleteTurnError
    ? error.message
    : '会话运行失败'

  console.error(message)
  process.exitCode = 1
})
