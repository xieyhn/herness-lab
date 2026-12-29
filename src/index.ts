import { DatabaseSync } from 'node:sqlite'
import { models } from './models.ts'
import { createProjectAgent } from './project-agent.ts'
import { createSqliteSessionCatalog } from './storage/sqlite.ts'

async function main() {
  const db = new DatabaseSync(':memory:')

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
    const session = agent.createSession()

    agent.renameSession(session.id, '存储接口验证')

    agent.closeSession(session.id)

    const reopened = agent.openSession(session.id)

    console.log('会话标题', agent.listSessions()[0]?.title)
    console.log('同一会话', reopened.id === session.id)
    console.log('新实例', reopened !== session)
    console.log('历史轮数', reopened.getTurns().length)
  }
  finally {
    await agent.close()
    db.close()
  }
}

main().catch(() => {
  console.error('存储接口验证失败')
  process.exitCode = 1
})
