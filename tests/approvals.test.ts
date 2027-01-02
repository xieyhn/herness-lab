import type { ToolApprovalPause } from '../src/agent/pauses.ts'
import { randomUUID } from 'node:crypto'
import { mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, expect, it, onTestFinished, vi } from 'vitest'
import { hasPendingApproval } from '../src/agent/approvals.ts'
import { TurnConflictError } from '../src/agent/store.ts'
import { createHarness } from '../src/harness.ts'
import { createSqliteSessionCatalog } from '../src/storage/sqlite-catalog.ts'
import { fileTools } from '../src/tools/files.ts'
import { openWorkspace } from '../src/workspace/workspace.ts'
import { scriptedModel } from './model.ts'
import { getPause } from './pause.ts'

async function setup() {
  const root = mkdtempDisposableSync(join(tmpdir(), 'approvals-'))
  onTestFinished(() => root.remove())

  const paths = [
    'README.md',
    'design.md',
    'draft.md',
    'private.md',
  ]
  for (const path of paths)
    writeFileSync(join(root.path, path), `文件内容 ${path}`)

  const workspace = await openWorkspace(root.path)
  const requested = Promise.withResolvers<void>()
  const calls = paths.map(path => ({
    toolName: 'read_file',
    input: { path },
  }))
  const model = scriptedModel(() => {
    requested.resolve()
    return calls.splice(0)
  })
  const execute = vi.fn(fileTools.read_file.execute)
  const db = new DatabaseSync(':memory:')
  const sessionCatalog = createSqliteSessionCatalog(db)
  const h = createHarness({
    sessionCatalog,
    models: [model],
    tools: {
      read_file: { ...fileTools.read_file, execute },
    },
    async resolveProfile() {
      return {
        defaultModel: model,
        workspace,
        instructions: '查看项目文档',
        tools: {
          read_file: ({ path }) => {
            if (path === 'README.md')
              return 'allow'
            if (path === 'private.md')
              return 'deny'
            return { action: 'ask', reason: '内部文档' }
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

  const session = await h.createSession({ profileId: 'project' })
  const handle = session.startTurn('读取四份文档')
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

async function approvalPause(
  h: ReturnType<typeof createHarness>,
  sessionId: string,
): Promise<ToolApprovalPause> {
  const pause = await getPause(h, sessionId)
  assert.ok(pause?.reason === 'tool-approval')

  return pause
}

it('释放会话后仍能逐项答复，部分答复不可恢复，答复齐全也不会自动执行', async () => {
  const { h, session, model, execute, pauseRef } = await setup()
  await h.releaseSession(session.id)
  const details = await approvalPause(h, session.id)

  expect(pauseRef).toEqual({
    reason: 'tool-approval',
    pauseId: details.pauseId,
    sessionId: session.id,
    turnId: details.turnId,
    stepNo: 1,
  })
  expect(details).toMatchObject({
    ...pauseRef,
    profileId: 'project',
    createdAt: expect.any(String),
    status: 'waiting',
  })
  expect(details.calls.map(call => call.permission)).toEqual(['allow', 'ask', 'ask', 'deny'])
  expect(details.calls.filter(hasPendingApproval).map(call => call.toolCallId)).toEqual(['call-2', 'call-3'])
  expect(details.calls[0]?.approvalRequest).toBeNull()
  expect(details.calls[3]?.approvalRequest).toBeNull()
  expect(details.calls[1]).toMatchObject({
    toolCallId: 'call-2',
    toolName: 'read_file',
    input: { path: 'design.md' },
    permissionReason: '内部文档',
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
    comment: '允许本次读取',
  }
  await h.decideApproval(pauseRef, answer)
  const partial = await approvalPause(h, session.id)

  expect(partial).toMatchObject({
    ...pauseRef,
    status: 'waiting',
    createdAt: details.createdAt,
  })
  const pending = partial.calls.filter(hasPendingApproval)
  expect(pending.map(call => call.toolCallId)).toEqual(['call-3'])

  await expect(h.resumeSession(pauseRef)).rejects.toThrow('还有未答复的审批请求')
  await expect(h.decideApproval(pauseRef, {
    ...answer,
    decision: 'rejected',
    decidedBy: 'bob',
  })).rejects.toThrow()

  await h.decideApproval(pauseRef, {
    id: second.id,
    decision: 'rejected',
    decidedBy: 'bob',
  })

  const updated = await approvalPause(h, session.id)
  expect(updated).toMatchObject({
    ...pauseRef,
    status: 'ready',
    createdAt: details.createdAt,
  })
  expect(updated.calls.filter(hasPendingApproval)).toEqual([])
  expect(updated.calls[1]?.approvalRequest).toMatchObject({
    ...answer,
    decidedAt: expect.any(String),
  })
  expect(updated.calls[2]?.approvalRequest).toMatchObject({
    id: second.id,
    decision: 'rejected',
    decidedBy: 'bob',
  })
  expect(await h.getTurns(session.id)).toEqual([])
  expect(model.doStreamCalls).toHaveLength(1)
  expect(execute).not.toHaveBeenCalled()
})

it('用答复前查询的详情恢复时，按已保存的决定执行，审批记录不进入步骤结果', async () => {
  const { h, session, sessionCatalog, execute, db } = await setup()
  const details = await approvalPause(h, session.id)

  for (const call of details.calls) {
    if (!call.approvalRequest)
      continue

    await h.decideApproval(details, {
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
  assert.ok(context.resumeStep.type === 'tools')
  expect(context.resumeStep.step).not.toHaveProperty('recordedToolCalls')
  expect(context.recordedToolCalls.map(call => call.approvalRequest?.decision))
    .toEqual([
      undefined,
      'approved',
      'rejected',
      undefined,
    ])

  expect(details.calls.filter(hasPendingApproval)).toHaveLength(2)
  const turn = await h.resumeSession(details)
  expect(turn.status).toBe('finished')
  expect(execute.mock.calls.map(([input]) => input.path).toSorted()).toEqual(['README.md', 'design.md'])
  const step = turn.steps[0]
  assert.ok(step)
  expect(step.localToolResults.map(result => result.toolCallId)).toEqual([
    'call-1',
    'call-2',
    'call-3',
    'call-4',
  ])
  expect(step.localToolResults.map(result => result.output)).toMatchObject([
    {
      type: 'json',
      value: { text: '1: 文件内容 README.md' },
    },
    {
      type: 'json',
      value: { text: '1: 文件内容 design.md' },
    },
    { type: 'error-text' },
    { type: 'error-text' },
  ])
  expect(step).not.toHaveProperty('recordedToolCalls')
  expect(await getPause(h, session.id)).toBeNull()

  const closed = db.prepare('SELECT status, closed_at FROM turn_pauses WHERE id = ?')
    .get(details.pauseId)
  expect(closed).toEqual({
    status: 'resumed',
    closed_at: expect.any(String),
  })

  await expect(h.cancelTurn(details)).rejects.toBeInstanceOf(TurnConflictError)
})

it('最后一项答复与暂停就绪一并提交，失败时仍可重新答复', async () => {
  const { h, session, db, execute } = await setup()
  const pause = await approvalPause(h, session.id)
  const first = pause.calls[1]?.approvalRequest
  const last = pause.calls[2]?.approvalRequest
  assert.ok(first && last)

  await h.decideApproval(pause, {
    id: first.id,
    decision: 'approved',
    decidedBy: 'alice',
  })
  const waiting = await approvalPause(h, session.id)
  const reply = {
    id: last.id,
    decision: 'rejected' as const,
    decidedBy: 'bob',
  }

  db.exec(`
    CREATE TRIGGER fail_ready BEFORE UPDATE OF status ON turn_pauses
    WHEN NEW.status = 'ready'
    BEGIN SELECT RAISE(ABORT, 'ready failed'); END;
  `)

  await expect(h.decideApproval(pause, reply)).rejects.toThrow('ready failed')
  expect(db.isTransaction).toBe(false)
  expect(await getPause(h, session.id)).toEqual(waiting)
  expect(execute).not.toHaveBeenCalled()

  db.exec('DROP TRIGGER fail_ready')
  await h.decideApproval(pause, reply)

  expect(await getPause(h, session.id)).toMatchObject({
    status: 'ready',
    pauseId: pause.pauseId,
  })
})

it('同一步同一原因再次暂停时，旧引用和旧审批答复不能用于新暂停', async () => {
  const { db, h, session, sessionCatalog, execute } = await setup()
  const first = await approvalPause(h, session.id)

  for (const call of first.calls.filter(hasPendingApproval)) {
    assert.ok(call.approvalRequest)
    await h.decideApproval(first, {
      id: call.approvalRequest.id,
      decision: 'approved',
      decidedBy: 'alice',
    })
  }

  // 模拟执行方接手后在同一批调用启动前再次要求审批。
  const nextId = randomUUID()
  const insert = db.prepare(`
    INSERT INTO turn_pauses(id, turn_id, step_id, reason, status)
    SELECT ?, turn_id, step_id, reason, 'waiting' FROM turn_pauses WHERE id = ?
  `)

  expect(() => insert.run(nextId, first.pauseId)).toThrow('UNIQUE')

  const { store } = await sessionCatalog.open(session.id)
  const context = await store.loadResumeContext(first)
  await context.claimPausedStep([], vi.fn())
  insert.run(nextId, first.pauseId)
  const request = db.prepare(`
    INSERT INTO tool_approvals(id, pause_id, step_id, call_id)
    SELECT ?, ?, step_id, call_id FROM tool_approvals WHERE id = ?
  `)

  for (const call of first.calls.filter(hasPendingApproval)) {
    assert.ok(call.approvalRequest)
    request.run(randomUUID(), nextId, call.approvalRequest.id)
  }

  const next = await approvalPause(h, session.id)
  expect(next).toMatchObject({
    pauseId: nextId,
    status: 'waiting',
    turnId: first.turnId,
    stepNo: first.stepNo,
    reason: first.reason,
  })
  expect(next.calls.filter(hasPendingApproval)).toHaveLength(2)

  const oldRequest = first.calls[1]?.approvalRequest
  const newRequest = next.calls[1]?.approvalRequest
  assert.ok(oldRequest && newRequest)

  await expect(h.decideApproval(first, {
    id: newRequest.id,
    decision: 'approved',
    decidedBy: 'bob',
  })).rejects.toBeInstanceOf(TurnConflictError)
  await expect(h.decideApproval(next, {
    id: oldRequest.id,
    decision: 'approved',
    decidedBy: 'bob',
  })).rejects.toBeInstanceOf(TurnConflictError)
  await expect(h.cancelTurn(first)).rejects.toBeInstanceOf(TurnConflictError)
  await expect(h.resumeSession(first)).rejects.toBeInstanceOf(TurnConflictError)
  await expect(context.claimPausedStep([], vi.fn())).rejects.toBeInstanceOf(TurnConflictError)
  expect(await getPause(h, session.id)).toEqual(next)
  expect(execute).not.toHaveBeenCalled()

  for (const call of next.calls.filter(hasPendingApproval)) {
    assert.ok(call.approvalRequest)
    await h.decideApproval(next, {
      id: call.approvalRequest.id,
      decision: 'rejected',
      decidedBy: 'bob',
    })
  }

  expect(await h.resumeSession(next)).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(execute.mock.calls.map(([input]) => input.path)).toEqual(['README.md'])
})

it('审批只属于原会话和原暂停，等待期间该会话不能切换模型，其他会话可继续', async () => {
  const { h, session, model, pauseRef } = await setup()
  const other = await h.createSession({ profileId: 'project' })
  const details = await approvalPause(h, session.id)
  const approvalRequest = details.calls[1]?.approvalRequest
  assert.ok(approvalRequest)
  await expect(session.selectModel(model)).rejects.toThrow()

  for (const ref of [
    { ...pauseRef, sessionId: other.id },
    {
      ...pauseRef,
      pauseId: randomUUID(),
    },
  ]) {
    await expect(h.decideApproval(ref, {
      id: approvalRequest.id,
      decision: 'approved',
      decidedBy: 'alice',
    })).rejects.toBeInstanceOf(TurnConflictError)
    await expect(h.cancelTurn(ref)).rejects.toBeInstanceOf(TurnConflictError)
    await expect(h.resumeSession(ref)).rejects.toBeInstanceOf(TurnConflictError)
  }

  expect(await other.runTurn('独立问题')).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(await getPause(h, other.id)).toBeNull()
  expect(await getPause(h, session.id)).toEqual(details)
})

it('取消等待中的轮次后，补充保留未用计数，所有调用跳过，迟到的答复和恢复均失效', async () => {
  const {
    h,
    session,
    model,
    execute,
    handle,
    delivery,
    turn,
    pauseRef,
    db,
  } = await setup()
  expect(await delivery).toEqual({ status: 'unused' })
  expect(turn.unusedSupplementCount).toBe(1)
  expect(await handle.steer('迟到的补充')).toEqual({ status: 'not-active' })

  const details = await approvalPause(h, session.id)
  const approvalRequest = details.calls[1]?.approvalRequest
  assert.ok(approvalRequest)

  await h.cancelTurn(pauseRef)

  expect(await getPause(h, session.id)).toBeNull()

  const closed = db.prepare('SELECT status, closed_at FROM turn_pauses WHERE id = ?')
    .get(pauseRef.pauseId)
  expect(closed).toEqual({
    status: 'cancelled',
    closed_at: expect.any(String),
  })

  await expect(h.cancelTurn(pauseRef)).rejects.toThrow()
  await expect(h.resumeSession(pauseRef)).rejects.toThrow()
  await expect(h.decideApproval(pauseRef, {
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
  const before = await getPause(h, session.id)

  db.exec(`
    CREATE TRIGGER fail_cancel BEFORE UPDATE OF reason ON turns
    WHEN NEW.reason = 'aborted'
    BEGIN SELECT RAISE(ABORT, 'cancel failed'); END;
  `)
  await expect(h.cancelTurn(pauseRef)).rejects.toThrow('cancel failed')
  expect(db.isTransaction).toBe(false)
  expect(await getPause(h, session.id)).toEqual(before)
  expect(db.prepare('SELECT status FROM tool_calls ORDER BY position').all().map(row => row.status))
    .toEqual([
      'planned',
      'planned',
      'planned',
      'skipped',
    ])
  db.exec('DROP TRIGGER fail_cancel')
  await h.cancelTurn(pauseRef)

  expect(await getPause(h, session.id)).toBeNull()
})

it('审批绑定原始参数和调用，答复后不可更换审批对象或改写决定', async () => {
  const { db, h, session } = await setup()
  const details = await approvalPause(h, session.id)
  const approvalRequest = details.calls[1]?.approvalRequest
  assert.ok(approvalRequest)
  const reply = {
    id: approvalRequest.id,
    decision: 'approved' as const,
    decidedBy: 'alice',
  }

  await expect(h.decideApproval(details, {
    ...reply,
    decidedBy: '  ',
  })).rejects.toThrow()

  const changeCall = db.prepare('UPDATE tool_approvals SET call_id = ? WHERE id = ?')
  const changePause = db.prepare('UPDATE tool_approvals SET pause_id = ? WHERE id = ?')
  expect(() => changeCall.run('call-1', approvalRequest.id)).toThrow('不可更改')
  expect(() => changePause.run(randomUUID(), approvalRequest.id)).toThrow('不可更改')

  await h.decideApproval(details, reply)

  const changeInput = db.prepare('UPDATE tool_calls SET input_json = ? WHERE call_id = ?')
  const changeDecision = db.prepare('UPDATE tool_approvals SET decision = ? WHERE id = ?')
  expect(() => changeInput.run('{"path":"private.md"}', 'call-2')).toThrow('不可更改')
  expect(() => changeDecision.run('rejected', approvalRequest.id)).toThrow('不可更改')

  expect((await approvalPause(h, session.id)).calls[1]).toMatchObject({
    input: { path: 'design.md' },
    approvalRequest: reply,
  })
})
