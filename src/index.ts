import { mkdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { IncompleteTurnError, TurnConflictError } from './agent/store.ts'
import { flash, pro } from './models.ts'
import { createProjectHarness } from './project-harness.ts'
import { createSqliteSessionCatalog } from './storage/sqlite-catalog.ts'

async function main() {
  mkdirSync('.harness-lab', { recursive: true })

  using db = new DatabaseSync('.harness-lab/sessions.sqlite')

  const harness = createProjectHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [flash, pro],
    cwd: process.cwd(),
    sessionDefaults: {
      model: flash,
      instructions: '首次查询项目依赖和脚本时，分别调用对应工具。回顾之前的查询时，引用本次对话中已有的工具结果。没有记录就明确说明。用户要求重新核实时再调用工具。',
      toolNames: ['read_dependencies', 'check_package_script'],
    },
  })

  try {
    let id = process.argv[2]

    if (!id) {
      const session = await harness.createSession()
      id = session.id
      console.log('会话 ID', id)

      const turn = await session.runTurn(
        '请用 read_dependencies 查询 devDependencies 中 typescript 的版本声明。',
      )

      await harness.releaseSession(id)
      console.log('结果', turn.reason, turn.text)
    }

    for (const turn of await harness.getTurns(id)) {
      console.log('历史', turn.id, turn.model.provider, turn.model.modelId, turn.reason, turn.text)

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
    await harness.close()
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof IncompleteTurnError || error instanceof TurnConflictError
    ? error.message
    : '会话读写失败')

  process.exitCode = 1
})
