import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { hasPendingApproval } from './agent/approvals.ts'
import { createHarness } from './harness.ts'
import { flash } from './models.ts'
import { createSqliteSessionCatalog } from './storage/sqlite-catalog.ts'
import { orderTools } from './tools/orders.ts'

function openHarness(db: DatabaseSync) {
  const orders = new Map([
    ['1001', '已发货'],
    ['1002', '待付款'],
    ['1003', '已签收'],
  ])

  return createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [flash],
    tools: orderTools,
    maxSteps: 2,

    async resolveProfile(id: string) {
      if (id !== 'east')
        throw new Error('店铺不可用')

      return {
        resource: { orders },
        defaultModel: flash,
        instructions: '第一步同时调用三次 read_order，每笔订单一次。收到结果后直接汇总，查询被拒绝时明确告知无法查询，不重试、不猜测。',
        tools: {
          read_order: ({ orderId }) => {
            if (orderId === '1001')
              return 'allow'
            if (orderId === '1002')
              return { action: 'ask', reason: '跨部门查询' }
            return 'deny'
          },
        },
      }
    },
  })
}

async function requestOrders(file: string) {
  using db = new DatabaseSync(file)
  const harness = openHarness(db)
  try {
    const session = await harness.createSession({ profileId: 'east' })
    const turn = await session.runTurn('请同时查询订单 1001、1002、1003 的状态。', {
      signal: AbortSignal.timeout(60_000),
    })
    assert.equal(turn.status, 'paused')
    assert.equal(turn.pause.stepNo, 1)
    assert.equal(db.isTransaction, false)
    assert.deepEqual(await harness.getTurns(session.id), [])
    return session.id
  }
  finally {
    await harness.close()
  }
}

async function main() {
  using root = mkdtempDisposableSync(join(tmpdir(), 'orders-'))
  const file = join(root.path, 'orders2.sqlite')
  const sessionId = await requestOrders(file)

  using db = new DatabaseSync(file)
  const harness = openHarness(db)
  try {
    const details = await harness.getStepApprovalDetails(sessionId)
    assert.ok(details)
    const callsAwaitingApproval = details.calls.filter(hasPendingApproval)
    assert.equal(callsAwaitingApproval.length, 1)
    const [call] = callsAwaitingApproval
    assert.ok(call?.approvalRequest)
    assert.equal(call.toolName, 'read_order')
    assert.deepEqual(call.input, { orderId: '1002' })
    console.log('待审批', call.toolName, call.input, call.permissionReason)

    // 示例由宿主明确批准这一笔虚构订单，生产环境从已认证的审批操作取得决定和身份。
    await harness.decideApproval(sessionId, {
      id: call.approvalRequest.id,
      decision: 'approved',
      decidedBy: 'demo-reviewer',
    })

    const turn = await harness.resumeTurn(details)
    assert.equal(turn.status, 'finished')
    assert.equal(turn.reason, 'stop')
    assert.equal(await harness.getStepApprovalDetails(sessionId), null)

    const [saved] = await harness.getTurns(sessionId)
    assert.equal(saved?.id, details.turnId)
    const calls = saved.steps[0]?.localCalls
    assert.equal(calls?.filter(call => call.outcome === 'returned').length, 2)
    assert.equal(calls?.filter(call => call.outcome === 'skipped').length, 1)
    console.log('模型回答', turn.text)
    console.log('模型请求次数', saved.steps.length)
    console.log('Token', saved.steps.reduce((sum, step) => sum + (step.model.usage?.totalTokens ?? 0), 0))
  }
  finally {
    await harness.close()
  }
}

main().catch((error: unknown) => {
  const kind = error instanceof Error
    ? error.name
    : 'UnknownError'
  console.error('验收失败', kind)
  process.exitCode = 1
})
