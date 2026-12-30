import { mkdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { createHarness } from './harness.ts'
import { flash } from './models.ts'
import { createSqliteSessionCatalog } from './storage/sqlite-catalog.ts'
import { createPackageTools } from './tools/package-json.ts'

async function main() {
  mkdirSync('.harness-lab', { recursive: true })

  using db = new DatabaseSync('.harness-lab/harness.sqlite')

  const harness = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [flash],
    defaultModel: flash,
    instructions: '逐项调用对应工具核实。遇到拒绝就报告无法核实，不要重试或猜测。',
    tools: createPackageTools(process.cwd()),
    authorizeTool: ({ toolName }) => toolName === 'read_package_manager',
  })

  try {
    const session = await harness.createSession()

    const answer = await session.runTurn(
      '请先用 read_package_manager 查询包管理器和版本，再用 check_package_script 检查 lint 脚本。',
    )

    const [turn] = await harness.getTurns(session.id)

    console.table(turn?.steps.flatMap(step => step.localCalls) ?? [])

    console.log(answer.reason, answer.text)
  }
  finally {
    await harness.close()
  }
}

main().catch((error: unknown) => {
  const kind = error instanceof Error
    ? error.name
    : 'UnknownError'

  console.error('运行失败', kind)
  process.exitCode = 1
})
