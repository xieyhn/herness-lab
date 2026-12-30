import { mkdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { flash } from './models.ts'
import { createProjectHarness } from './project-harness.ts'
import { createSqliteSessionCatalog } from './storage/sqlite-catalog.ts'

async function main() {
  mkdirSync('.harness-lab', { recursive: true })

  using db = new DatabaseSync('.harness-lab/ordered-sessions.sqlite')

  const harness = createProjectHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [flash],
    cwd: process.cwd(),
    sessionDefaults: {
      model: flash,
      instructions: '首次查询依赖时调用工具。回顾历史时直接引用已有结果。',
      toolNames: ['read_dependencies'],
    },
  })

  try {
    let id = process.argv[2]

    if (!id) {
      const source = await harness.createSession()

      const job = source.startTurn(
        '用 read_dependencies 查询 devDependencies 中 typescript 的版本声明。',
      )
      const supplement = job.steer('请保留版本号前的符号。')

      await job.result
      console.log('补充消息', await supplement)

      const [point] = await harness.getTurns(source.id)

      const hasResult = point?.steps.some(step =>
        step.outputMessages.some(message =>
          message.role === 'tool' && message.content.some(part =>
            part.type === 'tool-result'
            && part.toolName === 'read_dependencies'
            && part.output.type === 'json',
          ),
        ),
      )

      if (!point || point.reason !== 'stop' || !hasResult)
        throw new Error('首轮未取得依赖信息')

      await source.runTurn('只回复「原会话后续」。')

      const branch = await harness.forkSession(source.id, point.id)
      id = branch.id

      const original = await harness.getTurns(source.id)
      console.log('原会话顺序', original.map(turn => turn.turnNo))
    }

    console.log('分支 ID', id)

    const session = await harness.openSession(id)

    const answer = await session.runTurn(
      '根据已有工具结果，TypeScript 的版本声明是什么？',
    )

    console.log(answer.reason, answer.text)

    for (const turn of await harness.getTurns(id)) {
      const own = turn.ownerSessionId === id
      const tokens = turn.steps.map(step => step.usage?.totalTokens ?? '未上报')

      console.log('轮次', turn.turnNo, 'ID', turn.id, own ? '本会话' : '继承', tokens)
    }
  }
  finally {
    await harness.close()
  }
}

main().catch(() => {
  console.error('分支验证失败')
  process.exitCode = 1
})
