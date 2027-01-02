import type { RecordedToolCall } from './agent/approvals.ts'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import z from 'zod'
import { hasPendingApproval } from './agent/approvals.ts'
import { createHarness } from './harness.ts'
import { flash } from './models.ts'
import { createSqliteSessionCatalog } from './storage/sqlite-catalog.ts'
import { shell } from './tools/shell.ts'
import { openWorkspace } from './workspace/workspace.ts'

const command = 'node check.cjs'
const diagnosis = 'PAYMENT_GATEWAY_TIMEOUT'
const script = [
  'const passed = "PASS ✅ 订单明细校验通过\\n".repeat(1500)',
  'console.log(passed)',
  'console.log("FAIL payment.test.ts")',
  'console.log("等待支付服务返回结果，连接建立后仍未收到响应，已达到本次测试限定的最长等待时间。")',
  `console.log("错误码 ${diagnosis}")`,
  'console.log(passed)',
  'console.log("3000 passed, 1 failed")',
  'process.exitCode = 1',
].join('\n')

const instructions = [
  '每步只调用一个工具，等待结果后再继续，不重复运行检查。',
  '工具结果被裁剪时，用 resultId 搜索和读取原文。',
].join('')

const prompt = [
  `第一步用 shell 执行“${command}”，不要添加其他命令或参数。`,
  '第二步用 search_tool_output 搜索本次结果中的“FAIL”，limit 设为 1。',
  '第三步用 read_tool_output 从命中的 offset 读取同一份结果的 180 个字符。',
  '最后简要报告失败的测试文件和原文中的完整错误码。',
].join('')

function review(call: RecordedToolCall): string {
  assert.ok(call.approvalRequest?.purpose === 'execute')
  assert.equal(call.toolName, 'shell')
  assert.equal(shell.inputSchema.parse(call.input).command, command)
  console.log(`\n批准检查\n${call.preview}`)
  return call.approvalRequest.id
}

async function main(): Promise<void> {
  using root = mkdtempDisposableSync(join(tmpdir(), 'harness-outputs-'))
  const project = join(root.path, 'project')
  mkdirSync(project)
  writeFileSync(join(project, 'check.cjs'), script)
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
    tools: { shell },
    maxSteps: 5,
    maxToolOutputChars: 1000,

    async resolveProfile(profileId: string) {
      assert.equal(profileId, 'demo')
      return {
        resource: workspace,
        defaultModel: flash,
        instructions,
        tools: { shell: 'ask' },
      }
    },
  })

  try {
    const session = await harness.createSession({ profileId: 'demo' })
    const signal = AbortSignal.timeout(90_000)
    const start = await session.runTurn(prompt, { signal })
    if (start.status === 'finished')
      console.error('未收到预期的 Shell 审批，轮次结束原因', start.reason)
    assert.equal(start.status, 'paused')
    const state = await harness.getSessionState(session.id)
    assert.ok(state.status === 'paused' && state.pause.reason === 'tool-approval')
    const pending = state.pause.calls.filter(hasPendingApproval)
    assert.equal(pending.length, 1)
    const [call] = pending
    assert.ok(call)
    await harness.decideApproval(state.pause, {
      id: review(call),
      decision: 'approved',
      decidedBy: 'demo-reviewer',
    })

    const turn = await harness.resumeSession(state.pause, { signal })
    const [saved] = await harness.getTurns(session.id)
    assert.ok(saved && turn.status === 'finished')
    const steps = saved.steps.map(step => ({
      step: step.stepNo,
      requests: step.modelAttempts.length,
      tools: step.localCalls.map(item => item.toolName).join(', ') || '—',
      tokens: step.model.usage?.totalTokens ?? '未提供',
    }))
    const tokens = saved.steps.reduce((sum, step) => sum + (step.model.usage?.totalTokens ?? 0), 0)

    console.table(steps)
    console.log('模型请求次数', steps.reduce((sum, step) => sum + step.requests, 0))
    console.log('已报告的 Token 总数', tokens)
    assert.equal(turn.reason, 'stop')
    const results = saved.steps.flatMap(step => step.localToolResults)
    assert.deepEqual(results.map(result => result.toolName), [
      'shell',
      'search_tool_output',
      'read_tool_output',
    ])

    const [log, search, read] = results.map(result => result.output)
    assert.ok(log?.type === 'json' && search?.type === 'json' && read?.type === 'json')
    const { resultId, preview, totalChars } = z.object({
      truncated: z.literal(true),
      resultId: z.uuid(),
      preview: z.string(),
      totalChars: z.int(),
    }).parse(log.value)
    const { matches } = z.object({
      matches: z.array(z.object({
        offset: z.int(),
      })),
    }).parse(search.value)
    const { text, offset } = z.object({
      text: z.string(),
      offset: z.int(),
    }).parse(read.value)
    assert.equal(matches.length, 1)
    assert.equal(offset, matches[0]?.offset)
    assert.ok(!preview.includes(diagnosis) && !JSON.stringify(search).includes(diagnosis))
    assert.ok(text.startsWith('FAIL') && text.includes(diagnosis))
    assert.ok(turn.text.includes(diagnosis))
    assert.deepEqual(db.prepare('SELECT id FROM tool_outputs').all().map(row => row.id), [resultId])

    console.log(`\n完整结果 ${totalChars} 字符，预览 ${Array.from(preview).length} 字符`)
    console.log(`命中位置 ${offset}，读取 ${Array.from(text).length} 字符`)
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
