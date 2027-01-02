import assert from 'node:assert/strict'
import { once } from 'node:events'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { RuntimeInUseError } from '../src/agent/store.ts'
import { createHarness } from '../src/harness.ts'
import { createSqliteSessionCatalog } from '../src/storage/sqlite-catalog.ts'
import { openWorkspace } from '../src/workspace/workspace.ts'
import { scriptedModel } from './model.ts'

export const workerExit = {
  interruptedDuringStream: 71,
  runtimeInUse: 72,
}

async function main(): Promise<void> {
  const file = process.argv[2]
  assert.ok(file)

  const competing = process.argv[3] === 'compete'
  using db = new DatabaseSync(file)
  if (competing) {
    process.send?.('ready')
    await once(process, 'message')
  }

  const model = scriptedModel(() => [])
  const harness = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [model],
    tools: {},

    async resolveProfile() {
      return {
        instructions: '测试',
        defaultModel: model,
        tools: {},
        workspace: await openWorkspace(dirname(file)),
      }
    },
  })

  if (competing) {
    // 保持执行权，直到另一个进程也完成竞争。
    process.send?.('acquired')
    await once(process, 'message')
    await harness.close()
    return
  }

  const session = await harness.createSession({ profileId: 'demo' })

  // 模拟流式响应期间进程退出，无法执行 close()。
  await session.runTurn('中断', {
    onText: () => process.exit(workerExit.interruptedDuringStream),
  })
  throw new Error('未到达预期中断点')
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    if (error instanceof RuntimeInUseError)
      process.exit(workerExit.runtimeInUse)

    throw error
  })
}
