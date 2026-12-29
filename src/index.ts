import { mkdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { IncompleteTurnError, TurnConflictError } from './agent/store.ts'
import { models } from './models.ts'
import { createProjectAgent } from './project-agent.ts'
import { createSqliteSessionCatalog } from './storage/sqlite.ts'

async function main() {
  mkdirSync('.harness-lab', { recursive: true })

  using db = new DatabaseSync('.harness-lab/agent.sqlite')

  const catalog = createSqliteSessionCatalog(db, {
    modelKey: 'deepseek/flash',
    presetKey: 'project-v1',
  })

  const agent = createProjectAgent({
    catalog,
    models,
    cwd: process.cwd(),
  })

  try {
    const id = process.argv[2]

    const session = id
      ? await agent.openSession(id)
      : await agent.createSession()

    console.log('会话 ID', session.id)

    if (!id) {
      const turn = await session.run(
        '请用 read_dependencies 查询 devDependencies 中 typescript 的版本声明。',
      )

      console.log('结果', turn.reason, turn.text)
    }

    for (const turn of await session.getTurns()) {
      console.log('历史', turn.id, turn.modelId, turn.reason, turn.text)

      for (const step of turn.steps) {
        const roles = step.outputMessages.map(message => message.role)

        console.log(
          '步骤',
          step.stepNo,
          roles,
          step.usage?.totalTokens ?? '未上报',
        )
      }
    }
  }
  finally {
    await agent.close()
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof IncompleteTurnError || error instanceof TurnConflictError
    ? error.message
    : '会话读写失败')

  process.exitCode = 1
})
