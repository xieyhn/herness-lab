import { mkdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { createHarness } from './harness.ts'
import { flash } from './models.ts'
import { createSqliteSessionCatalog } from './storage/sqlite-catalog.ts'
import { createPackageTools } from './tools/package-json.ts'

async function main() {
  mkdirSync('.harness-lab', { recursive: true })

  using db = new DatabaseSync('.harness-lab/ordered-sessions.sqlite')

  const harness = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [flash],
    agent: {
      model: flash,
      instructions: '先调用可用工具核实项目配置，再回答。',
      tools: createPackageTools(process.cwd()),
      defaultToolNames: ['read_dependencies', 'check_package_script'],
    },
  })

  try {
    const session = await harness.createSession({
      toolNames: ['read_package_manager'],
    })

    const answer = await session.runTurn(
      '这个项目声明使用哪个包管理器和版本？',
    )

    const used = answer.steps.some(step =>
      step.outputMessages.some(message =>
        message.role === 'tool' && message.content.some(part =>
          part.type === 'tool-result'
          && part.toolName === 'read_package_manager'
          && part.output.type === 'json',
        ),
      ),
    )

    console.log('收到包管理器工具结果', used)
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

  console.error('项目配置查询失败', kind)
  process.exitCode = 1
})
