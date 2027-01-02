import type { RecordedToolCall } from './agent/approvals.ts'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { hasPendingApproval } from './agent/approvals.ts'
import { createHarness } from './harness.ts'
import { flash } from './models.ts'
import { createSqliteSessionCatalog } from './storage/sqlite-catalog.ts'
import { fileTools } from './tools/files.ts'
import { shell } from './tools/shell.ts'
import { openWorkspace } from './workspace/workspace.ts'

const path = 'config.ts'
const initial = 'export const retries = 3'
const target = 'export const retries = 5'
const checkCommand = `node --check ${path}`

const instructions = [
  '每一步只调用一个工具，必须等待本步结果再继续。',
  '按用户指定的顺序执行，失败时停止并报告原因。',
  '完成后直接简短回答。',
].join('')

const prompt = [
  `第一步用 create_file 创建 ${path}，内容严格为“${initial}”，不包含引号、分号或代码围栏。`,
  '第二步用 read_file 读取它。',
  '第三步用 edit_file 把“retries = 3”精确替换为“retries = 5”。',
  `第四步用 shell 执行命令“${checkCommand}”检查语法，不要添加其他命令或参数。`,
  '最后报告变更和语法检查结果。',
].join('')

// 演示宿主只批准这两项文件变更和固定的语法检查。
function review(call: RecordedToolCall, file: string): string {
  assert.ok(call.approvalRequest?.purpose === 'execute' && call.preview)

  if (call.toolName === 'create_file') {
    const input = fileTools.create_file.inputSchema.parse(call.input)
    assert.equal(input.path, path)
    assert.equal(input.content.trim(), initial)
  }
  else if (call.toolName === 'edit_file') {
    const input = fileTools.edit_file.inputSchema.parse(call.input)
    assert.equal(input.path, path)
    assert.equal(input.edits.length, 1)

    const [edit] = input.edits
    assert.ok(edit)

    const current = readFileSync(file, 'utf8')
    assert.equal(current.trim(), initial)
    assert.equal(current.replace(edit.oldText, () => edit.newText).trim(), target)
  }
  else {
    assert.equal(call.toolName, 'shell')
    const input = shell.inputSchema.parse(call.input)
    assert.equal(input.command, checkCommand)
    assert.equal(readFileSync(file, 'utf8').trim(), target)
  }

  console.log(`\n批准操作 · ${call.toolName} · ${path}\n${call.preview}`)
  return call.approvalRequest.id
}

async function main(): Promise<void> {
  using root = mkdtempDisposableSync(join(tmpdir(), 'harness-files-'))
  const project = join(root.path, 'project')
  mkdirSync(project)

  const file = join(project, path)
  const workspace = await openWorkspace(project, {
    shell: {
      env: {
        PATH: dirname(process.execPath),
        SystemRoot: process.env.SystemRoot,
      },
    },
  })
  using db = new DatabaseSync(join(root.path, 'session.sqlite'))
  const harness = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [flash],
    tools: { ...fileTools, shell },
    maxSteps: 6,

    async resolveProfile(profileId: string) {
      assert.equal(profileId, 'demo')

      return {
        resource: workspace,
        defaultModel: flash,
        instructions,
        tools: {
          create_file: 'ask',
          read_file: 'allow',
          edit_file: 'ask',
          shell: 'ask',
        },
      }
    },
  })

  try {
    const session = await harness.createSession({ profileId: 'demo' })
    const signal = AbortSignal.timeout(90_000)
    let turn = await session.runTurn(prompt, { signal })

    while (turn.status === 'paused') {
      const state = await harness.getSessionState(session.id)
      assert.ok(state.status === 'paused')
      const { pause } = state
      assert.ok(pause.reason === 'tool-approval' && turn.pause.pauseId === pause.pauseId)

      const pending = pause.calls.filter(hasPendingApproval)
      assert.equal(pending.length, 1)
      const [call] = pending
      assert.ok(call)

      await harness.decideApproval(pause, {
        id: review(call, file),
        decision: 'approved',
        decidedBy: 'demo-reviewer',
      })
      turn = await harness.resumeSession(pause, { signal })
    }

    assert.equal(turn.reason, 'stop')
    assert.equal((await harness.getSessionState(session.id)).status, 'idle')
    assert.equal(readFileSync(file, 'utf8').trim(), target)

    const [saved] = await harness.getTurns(session.id)
    assert.ok(saved)

    const calls = saved.steps.flatMap(step => step.localCalls)
    assert.deepEqual(calls.map(call => call.toolName), [
      'create_file',
      'read_file',
      'edit_file',
      'shell',
    ])
    assert.ok(calls.every(call => call.outcome === 'returned'))

    const results = saved.steps.flatMap(step => step.localToolResults)
    const check = results.find(result => result.toolName === 'shell')
    assert.partialDeepStrictEqual(check?.output, {
      type: 'json',
      value: { status: 'exited', exitCode: 0 },
    })
    console.log('\n语法检查通过', checkCommand)

    const steps = saved.steps.map(step => ({
      step: step.stepNo,
      requests: step.modelAttempts.length,
      tools: step.localCalls.map(call => call.toolName).join(', ') || '—',
      tokens: step.model.usage?.totalTokens ?? '未提供',
    }))

    const requests = steps.reduce((sum, step) => sum + step.requests, 0)
    const tokens = saved.steps.reduce(
      (sum, step) => sum + (step.model.usage?.totalTokens ?? 0),
      0,
    )

    console.log('\n执行记录')
    console.table(steps)
    console.log('模型请求次数', requests)
    console.log('已报告的 Token 总数', tokens)
    console.log(`\n模型回答\n${turn.text}`)
  }
  finally {
    await harness.close()
  }
}

main().catch((error: unknown) => {
  console.error('验收失败', error instanceof Error
    ? error.name
    : 'UnknownError')
  process.exitCode = 1
})
