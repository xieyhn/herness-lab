import { mkdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { deepSeek } from '@ai-sdk/deepseek'
import { createSessionCatalog } from './agent/store.ts'
import { createProjectAgent } from './project-agent.ts'

async function main() {
  mkdirSync('.harness-lab', { recursive: true })

  const db = new DatabaseSync('.harness-lab/sessions.sqlite')

  const agent = createProjectAgent({
    catalog: createSessionCatalog(db),
    model: deepSeek('deepseek-flash'),
    cwd: process.cwd(),
  })

  try {
    const session = agent.createSession()
    const { id } = session

    const title = () => agent.listSessions()
      .find(item => item.id === id)
      ?.title

    console.log('新建', title())

    const task = session.run('查询项目的 typescript 版本声明')

    console.log('运行中复用', agent.openSession(id) === session)

    const turn = await task

    console.log('自动标题', title(), turn.reason)

    if (turn.reason !== 'stop')
      process.exitCode = 1

    agent.renameSession(id, '项目依赖核对')

    agent.closeSession(id)

    const reopened = agent.openSession(id)

    console.log(
      '重新打开',
      reopened !== session,
      title(),
      reopened.getTurns().length,
    )
  }
  finally {
    await agent.close()
    db.close()
  }
}

main().catch(() => {
  console.error('会话管理失败')
  process.exitCode = 1
})
