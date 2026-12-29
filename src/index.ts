import { mkdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { createSessionCatalog } from './agent/store.ts'
import { models } from './models.ts'
import { createProjectAgent } from './project-agent.ts'

async function main() {
  mkdirSync('.harness-lab', { recursive: true })

  const db = new DatabaseSync('.harness-lab/sessions.sqlite')

  const catalog = createSessionCatalog(db, {
    modelKey: 'deepseek/flash',
    presetKey: 'project-v1',
  })

  const agent = createProjectAgent({
    catalog,
    models,
    cwd: process.cwd(),
  })

  try {
    const session = agent.createSession({
      modelKey: 'deepseek/flash',
      presetKey: 'deps-v1',
    })

    const first = await session.run(
      '查询 devDependencies 中 typescript 的版本声明',
    )

    console.log(
      first.modelId,
      first.presetKey,
      first.toolNames,
      first.reason,
    )

    if (first.reason !== 'stop') {
      process.exitCode = 1
      return
    }

    agent.configureSession(session.id, {
      modelKey: 'deepseek/v4-pro',
      presetKey: 'deps-v1',
    })

    agent.closeSession(session.id)

    const restored = agent.openSession(session.id)

    const second = await restored.run(
      '只根据之前的工具结果回答版本号，不重新查询。',
    )

    console.log(
      second.modelId,
      second.presetKey,
      second.toolNames,
      second.reason,
      second.text,
    )

    if (second.reason !== 'stop')
      process.exitCode = 1
  }
  finally {
    await agent.close()
    db.close()
  }
}

main().catch(() => {
  console.error('会话配置验证失败')
  process.exitCode = 1
})
