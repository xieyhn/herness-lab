import { DatabaseSync } from 'node:sqlite'
import { assert, expect, it, onTestFinished, vi } from 'vitest'
import { hasPendingApproval } from '../src/agent/approvals.ts'
import { createHarness } from '../src/harness.ts'
import { createSqliteSessionCatalog } from '../src/storage/sqlite-catalog.ts'
import { orderTools } from '../src/tools/orders.ts'
import { scriptedModel } from './model.ts'

async function setup() {
  const db = new DatabaseSync(':memory:')
  const requested = Promise.withResolvers<void>()
  const calls = ['1', '2', '3', '4'].map(orderId => ({
    toolName: 'read_order',
    input: { orderId },
  }))
  const model = scriptedModel(() => {
    requested.resolve()
    return calls.splice(0)
  })
  const execute = vi.fn(orderTools.read_order.execute)
  const sessionCatalog = createSqliteSessionCatalog(db)
  const h = createHarness({
    sessionCatalog,
    models: [model],
    tools: {
      read_order: { ...orderTools.read_order, execute },
    },
    async resolveProfile() {
      return {
        defaultModel: model,
        resource: {
          orders: new Map<string, string>(),
        },
        instructions: '查订单',
        tools: {
          read_order: ({ orderId }) => {
            if (orderId === '1')
              return 'allow'
            if (orderId === '4')
              return 'deny'
            return { action: 'ask', reason: '跨部门' }
          },
        },
      }
    },
  })

  onTestFinished(async () => {
    try {
      await h.close()
    }
    finally {
      db.close()
    }
  })

  const session = await h.createSession({ profileId: 'east' })
  const handle = session.startTurn('查询四笔订单')
  await Promise.race([requested.promise, handle.result])
  const delivery = handle.steer('未进入下一步的补充')
  const turn = await handle.result
  assert.ok(turn.status === 'paused')

  return {
    db,
    h,
    sessionCatalog,
    session,
    model,
    execute,
    handle,
    delivery,
    turn,
    pauseRef: turn.pause,
  }
}

it('释放会话后仍能逐项答复，部分答复不可恢复，答复齐全也不会自动执行', async () => {
  const { h, session, model, execute, pauseRef } = await setup()
  await h.releaseSession(session.id)
  const details = await h.getStepApprovalDetails(session.id)
  assert.ok(details)
  expect(pauseRef).toEqual({
    type: 'tool-approval',
    sessionId: session.id,
    turnId: details.turnId,
    stepNo: 1,
  })
  expect(details).toMatchObject({ ...pauseRef, profileId: 'east' })
  expect(details.calls.map(call => call.permission)).toEqual(['allow', 'ask', 'ask', 'deny'])
  expect(details.calls.filter(hasPendingApproval).map(call => call.toolCallId)).toEqual(['call-2', 'call-3'])
  expect(details.calls[0]?.approvalRequest).toBeNull()
  expect(details.calls[3]?.approvalRequest).toBeNull()
  expect(details.calls[1]).toMatchObject({
    toolCallId: 'call-2',
    toolName: 'read_order',
    input: { orderId: '2' },
    permissionReason: '跨部门',
    approvalRequest: {
      requestedAt: expect.any(String),
      decision: null,
    },
  })
  const first = details.calls[1]?.approvalRequest
  const second = details.calls[2]?.approvalRequest
  assert.ok(first && second)

  const answer = {
    id: first.id,
    decision: 'approved' as const,
    decidedBy: 'alice',
    comment: '允许本次查询',
  }
  await h.decideApproval(session.id, answer)
  const partial = await h.getStepApprovalDetails(session.id)
  expect(partial?.calls.filter(hasPendingApproval).map(call => call.toolCallId)).toEqual(['call-3'])
  await expect(h.resumeTurn(pauseRef)).rejects.toThrow('还有未答复的审批请求')
  await expect(h.decideApproval(session.id, {
    ...answer,
    decision: 'rejected',
    decidedBy: 'bob',
  })).rejects.toThrow()
  await h.decideApproval(session.id, { id: second.id, decision: 'rejected', decidedBy: 'bob' })

  const updated = await h.getStepApprovalDetails(session.id)
  expect(updated?.calls.filter(hasPendingApproval)).toEqual([])
  expect(updated?.calls[1]?.approvalRequest).toMatchObject({
    ...answer,
    decidedAt: expect.any(String),
  })
  expect(updated?.calls[2]?.approvalRequest).toMatchObject({ id: second.id, decision: 'rejected', decidedBy: 'bob' })
  expect(await h.getTurns(session.id)).toEqual([])
  expect(model.doStreamCalls).toHaveLength(1)
  expect(execute).not.toHaveBeenCalled()
})

it('用答复前查询的详情恢复时，按已保存的决定执行，审批记录不进入步骤结果', async () => {
  const { h, session, sessionCatalog, execute } = await setup()
  const details = await h.getStepApprovalDetails(session.id)
  assert.ok(details)
  for (const call of details.calls) {
    if (!call.approvalRequest)
      continue
    await h.decideApproval(session.id, {
      id: call.approvalRequest.id,
      decision: call.toolCallId === 'call-2'
        ? 'approved'
        : 'rejected',
      decidedBy: 'alice',
    })
  }

  const { store, assertCanOpen } = await sessionCatalog.open(session.id)
  assertCanOpen(details)
  const context = await store.loadResumeContext(details)
  expect(context).not.toHaveProperty('pause')
  expect(context.pausedStep).not.toHaveProperty('recordedToolCalls')
  expect(context.recordedToolCalls.map(call => call.approvalRequest?.decision))
    .toEqual([
      undefined,
      'approved',
      'rejected',
      undefined,
    ])

  expect(details.calls.filter(hasPendingApproval)).toHaveLength(2)
  const turn = await h.resumeTurn(details)
  expect(turn.status).toBe('finished')
  expect(execute.mock.calls.map(([input]) => input.orderId).toSorted()).toEqual(['1', '2'])
  const step = turn.steps[0]
  assert.ok(step)
  expect(step.localToolResults.map(result => result.toolCallId)).toEqual(['call-1', 'call-2', 'call-3', 'call-4'])
  expect(step).not.toHaveProperty('recordedToolCalls')
  expect(await h.getStepApprovalDetails(session.id)).toBeNull()
})

it('审批只属于原会话和原步骤，等待期间该会话不能切换模型，其他会话可继续', async () => {
  const { h, session, model, pauseRef } = await setup()
  const other = await h.createSession({ profileId: 'east' })
  const details = await h.getStepApprovalDetails(session.id)
  const approvalRequest = details?.calls[1]?.approvalRequest
  assert.ok(approvalRequest)
  await expect(session.selectModel(model)).rejects.toThrow()
  await expect(h.decideApproval(other.id, {
    id: approvalRequest.id,
    decision: 'approved',
    decidedBy: 'alice',
  })).rejects.toThrow()
  await expect(h.cancelTurn({ ...pauseRef, sessionId: other.id })).rejects.toThrow()
  await expect(h.cancelTurn({ ...pauseRef, stepNo: pauseRef.stepNo + 1 })).rejects.toThrow()
  await expect(h.cancelTurn({ ...pauseRef, turnId: pauseRef.turnId + 1 })).rejects.toThrow()
  expect(await other.runTurn('独立问题')).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(await h.getStepApprovalDetails(other.id)).toBeNull()
  expect(await h.getStepApprovalDetails(session.id)).toEqual(details)
})

it('取消等待中的轮次后，补充保留未用计数，所有调用跳过，迟到的答复和恢复均失效', async () => {
  const { h, session, model, execute, handle, delivery, turn, pauseRef } = await setup()
  expect(await delivery).toEqual({ status: 'unused' })
  expect(turn.unusedSupplementCount).toBe(1)
  expect(await handle.steer('迟到的补充')).toEqual({ status: 'not-active' })
  const details = await h.getStepApprovalDetails(session.id)
  const approvalRequest = details?.calls[1]?.approvalRequest
  assert.ok(approvalRequest)

  await h.cancelTurn(pauseRef)
  expect(await h.getStepApprovalDetails(session.id)).toBeNull()
  await expect(h.cancelTurn(pauseRef)).rejects.toThrow()
  await expect(h.resumeTurn(pauseRef)).rejects.toThrow()
  await expect(h.decideApproval(session.id, {
    id: approvalRequest.id,
    decision: 'approved',
    decidedBy: 'alice',
  })).rejects.toThrow()
  const [saved] = await h.getTurns(session.id)
  expect(saved).toMatchObject({ id: pauseRef.turnId, reason: 'aborted', unusedSupplementCount: 1 })
  expect(saved?.steps[0]?.localCalls.map(call => call.outcome)).toEqual([
    'skipped',
    'skipped',
    'skipped',
    'skipped',
  ])
  expect(execute).not.toHaveBeenCalled()
  expect(model.doStreamCalls).toHaveLength(1)
  expect(await session.runTurn('新问题')).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).not.toContain('补充')
})

it('取消写入中断时恢复原暂停状态，待审批调用仍能处理', async () => {
  const { db, h, session, pauseRef } = await setup()
  const before = await h.getStepApprovalDetails(session.id)
  db.exec(`
    CREATE TRIGGER fail_cancel BEFORE UPDATE OF reason ON turns
    WHEN NEW.reason = 'aborted'
    BEGIN SELECT RAISE(ABORT, 'cancel failed'); END;
  `)
  await expect(h.cancelTurn(pauseRef)).rejects.toThrow('cancel failed')
  expect(db.isTransaction).toBe(false)
  expect(await h.getStepApprovalDetails(session.id)).toEqual(before)
  expect(db.prepare('SELECT status FROM tool_calls ORDER BY position').all().map(row => row.status))
    .toEqual([
      'planned',
      'planned',
      'planned',
      'skipped',
    ])
  db.exec('DROP TRIGGER fail_cancel')
  await h.cancelTurn(pauseRef)
  expect(await h.getStepApprovalDetails(session.id)).toBeNull()
})

it('审批绑定原始参数和调用，答复后不可更换审批对象或改写决定', async () => {
  const { db, h, session } = await setup()
  const details = await h.getStepApprovalDetails(session.id)
  const approvalRequest = details?.calls[1]?.approvalRequest
  assert.ok(approvalRequest)
  const reply = { id: approvalRequest.id, decision: 'approved' as const, decidedBy: 'alice' }
  await expect(h.decideApproval(session.id, { ...reply, decidedBy: '  ' })).rejects.toThrow()
  expect(() => db.prepare('UPDATE tool_approvals SET call_id = ? WHERE id = ?').run('call-1', approvalRequest.id))
    .toThrow('不可更改')
  await h.decideApproval(session.id, reply)
  expect(() => db.prepare('UPDATE tool_calls SET input_json = ? WHERE call_id = ?').run('{"orderId":"9"}', 'call-2'))
    .toThrow('不可更改')
  expect(() => db.prepare('UPDATE tool_approvals SET decision = ? WHERE id = ?').run('rejected', approvalRequest.id))
    .toThrow('不可更改')
  expect((await h.getStepApprovalDetails(session.id))?.calls[1]).toMatchObject({
    input: { orderId: '2' },
    approvalRequest: reply,
  })
})
