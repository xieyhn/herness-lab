// 由 reconciliation.test.ts 在独立进程中执行，退出点位于文件已发布、结果尚未提交之间。
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHarness } from '../src/harness.ts'
import { createSqliteSessionCatalog } from '../src/storage/sqlite-catalog.ts'
import { fileTools } from '../src/tools/files.ts'
import { openWorkspace } from '../src/workspace/workspace.ts'
import { scriptedModel } from './model.ts'

async function main(): Promise<void> {
  const [, , root, toolName] = process.argv
  assert.ok(root && (toolName === 'create_file' || toolName === 'edit_file'))
  const db = new DatabaseSync(join(root, 'history.sqlite'))
  const workspace = await openWorkspace(join(root, 'workspace'))
  const path = 'answer.ts'
  const input = toolName === 'create_file'
    ? { path, content: 'export const answer = 42\n' }
    : {
        path,
        edits: [
          { oldText: 'answer = 1', newText: 'answer = 42' },
        ],
      }
  const model = scriptedModel((prompt) => {
    if (toolName === 'edit_file' && prompt.at(-1)?.role === 'user') {
      return [
        {
          toolName: 'read_file',
          input: { path },
        },
      ]
    }

    return [
      {
        toolName: 'find_files',
        input: { pattern: '*.ts' },
      },
      { toolName, input },
      {
        toolName: 'read_file',
        input: { path },
      },
    ]
  })
  const harness = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [model],
    tools: fileTools,

    async resolveProfile() {
      return {
        defaultModel: model,
        workspace,
        instructions: '修改工作区',
        tools: {
          read_file: 'allow',
          find_files: 'allow',
          create_file: 'ask',
          edit_file: 'ask',
        },
      }
    },
  })

  const session = await harness.createSession({ profileId: 'demo' })
  await session.runTurn('修改 answer.ts')
  const state = await harness.getSessionState(session.id)
  assert.ok(state.status === 'paused')
  const { pause } = state
  assert.ok(pause.reason === 'tool-approval')
  const request = pause.calls[1]?.approvalRequest
  assert.ok(request?.purpose === 'execute')

  await harness.decideApproval(pause, {
    id: request.id,
    decision: 'approved',
    decidedBy: 'tester',
  })

  db.function('simulate_power_loss', () => process.exit(71))

  db.exec(`
    CREATE TEMP TRIGGER stop_after_publish BEFORE UPDATE OF status ON tool_calls
    WHEN NEW.status = 'returned' AND NEW.has_side_effects = 1
    BEGIN SELECT simulate_power_loss(); END;
  `)

  await harness.resumeSession(pause)
  throw new Error('未到达预期中断点')
}

main().catch((error: unknown) => {
  console.error('中断测试未到达预期退出点', error instanceof Error
    ? error.name
    : 'UnknownError')
  process.exitCode = 1
})
