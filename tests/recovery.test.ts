import type { MockLanguageModelV4 } from 'ai/test'
import { mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, expect, it, vi } from 'vitest'
import z from 'zod'
import { TurnConflictError } from '../src/agent/store.ts'
import { defineTool } from '../src/agent/tool-catalog.ts'
import { createHarness } from '../src/harness.ts'
import { createSqliteSessionCatalog } from '../src/storage/sqlite-catalog.ts'
import { createSqliteToolWriter } from '../src/storage/sqlite-tools.ts'
import { fileTools } from '../src/tools/files.ts'
import { openWorkspace } from '../src/workspace/workspace.ts'
import { batchModel, scriptedModel, toolModel } from './model.ts'
import { getPause } from './pause.ts'
import { emptyWorkspace } from './test-workspace.ts'

function open(db: DatabaseSync, model: MockLanguageModelV4, maxSteps = 1) {
  const h = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    maxSteps,
    models: [model],
    tools: {},

    async resolveProfile() {
      return {
        instructions: '恢复测试',
        defaultModel: model,
        tools: {},
        workspace: await emptyWorkspace,
      }
    },
  })

  return { ...h, [Symbol.asyncDispose]: h.close }
}

function readScenario(db: DatabaseSync, model: MockLanguageModelV4, permission: 'allow' | 'ask' = 'allow') {
  const execute = vi.fn(async () => ({ type: 'text' as const, value: '原快照' }))
  const read = defineTool({
    description: '读取',
    hasSideEffects: false,
    inputSchema: z.strictObject({}),
    execute,
  })
  const resolveProfile = vi.fn(async () => ({
    defaultModel: model,
    instructions: '测试',
    workspace: await emptyWorkspace,
    tools: { read: permission },
  }))

  function start(maxSteps: number) {
    const h = createHarness({
      sessionCatalog: createSqliteSessionCatalog(db),
      models: [model],
      tools: { read },
      resolveProfile,
      maxSteps,
    })

    return { ...h, [Symbol.asyncDispose]: h.close }
  }

  return { start, execute, resolveProfile }
}

function failSave(db: DatabaseSync): void {
  db.exec(`
    CREATE TEMP TRIGGER interrupt
    BEFORE UPDATE OF finish_reason ON steps
    BEGIN
      SELECT RAISE(ABORT, '中断模型保存');
    END;
  `)
}

function failFinish(db: DatabaseSync): void {
  db.exec(`
    CREATE TEMP TRIGGER interrupt
    BEFORE UPDATE OF reason ON turns
    BEGIN
      SELECT RAISE(ABORT, '结束中断');
    END;
  `)
}

async function interruptModels(db: DatabaseSync, count: number): Promise<string[]> {
  const model = scriptedModel(() => [])

  await using h = open(db, model)
  const ids: string[] = []
  failSave(db)

  for (let i = 0; i < count; ++i) {
    const session = await h.createSession({ profileId: 'p' })
    await expect(session.runTurn(String(i))).rejects.toThrow('中断模型保存')

    ids.push(session.id)
  }

  db.exec('DROP TRIGGER interrupt')

  return ids
}

it.each([
  ['尝试丢失', 'DELETE FROM model_attempts'],
  ['尝试已结束', 'UPDATE model_attempts SET status = \'responded\''],
])('模型中断但%s时，修复回滚，列表与详情都报告受阻', async (_, damage) => {
  using db = new DatabaseSync(':memory:')
  const [id] = await interruptModels(db, 1)
  assert.ok(id)
  db.exec('DELETE FROM turn_pauses')
  db.exec(damage)

  const model = scriptedModel(() => [])
  await using next = open(db, model)
  const state = await next.getSessionState(id)
  expect(state).toMatchObject({ status: 'blocked', reason: 'repair-failed' })
  expect((await next.listSessions())[0]?.state).toEqual(state)
  expect(db.prepare('SELECT * FROM turn_pauses').all()).toEqual([])
  expect(model.doStreamCalls).toHaveLength(0)
})

it('审批接手后连续两次在工具启动前退出，原批准仅用于原调用，旧执行方不能接手', async () => {
  using db = new DatabaseSync(':memory:')
  const model = toolModel('submit', { requestId: '701' })
  const prepare = vi.fn(async () => ({
    status: 'prepared' as const,
    recoveryData: 'operation-1',
  }))
  const execute = vi.fn(async () => ({ type: 'text' as const, value: '已提交' }))
  const reconcile = vi.fn(async () => ({ status: 'unresolved' as const, reason: '未知' }))
  const submit = defineTool({
    description: '提交请求',
    hasSideEffects: true,
    inputSchema: z.strictObject({
      requestId: z.string(),
    }),
    prepare,
    execute,
    reconcile,
  })

  function restart() {
    const h = createHarness({
      sessionCatalog: createSqliteSessionCatalog(db),
      models: [model],
      tools: { submit },

      async resolveProfile() {
        return {
          instructions: '测试',
          defaultModel: model,
          tools: { submit: 'ask' },
          workspace: await emptyWorkspace,
        }
      },
    })

    return { ...h, [Symbol.asyncDispose]: h.close }
  }

  async function approve() {
    await using h = restart()
    const session = await h.createSession({ profileId: 'p' })
    await session.runTurn('提交')
    const pause = await getPause(h, session.id)
    assert.ok(pause?.reason === 'tool-approval')
    const request = pause.calls[0]?.approvalRequest
    assert.ok(request)

    await h.decideApproval(pause, {
      id: request.id,
      decision: 'approved',
      decidedBy: 'alice',
    })

    db.exec(`
      CREATE TEMP TRIGGER interrupt
      BEFORE UPDATE OF status ON tool_calls
      WHEN NEW.status = 'started'
      BEGIN
        SELECT RAISE(ABORT, '模拟启动前退出');
      END;
    `)

    await expect(h.resumeSession(pause)).rejects.toThrow('模拟启动前退出')

    return { pause, request }
  }

  const { pause, request } = await approve()
  const { sessionId } = pause

  {
    await using h = restart()

    expect(await h.getTurns(sessionId)).toEqual([])
    const interrupted = await getPause(h, sessionId)
    assert.ok(interrupted?.reason === 'tool-interruption')
    expect(interrupted.calls[0]?.status).toBe('planned')
    expect(interrupted.status).toBe('ready')
    expect(model.doStreamCalls).toHaveLength(1)
    await expect(h.resumeSession(interrupted)).rejects.toThrow('模拟启动前退出')
  }

  db.exec('DROP TRIGGER interrupt')
  const stepId = db.prepare('SELECT step_id FROM tool_calls').get()?.step_id
  assert.ok(typeof stepId === 'number')
  const stale = createSqliteToolWriter(db, pause.pauseId)

  expect(() => stale.recordTool(stepId, {
    type: 'tool-start',
    toolCallId: 'call-1',
    reason: 'initial',
  })).toThrow()
  expect(execute).not.toHaveBeenCalled()

  await using h = restart()
  const pending = await getPause(h, sessionId)
  assert.ok(pending?.reason === 'tool-interruption')
  expect(execute).not.toHaveBeenCalled()
  await h.resumeSession(pending)
  const [saved] = await h.getTurns(sessionId)

  expect(saved?.reason).toBe('stop')

  const attempts = saved?.steps[0]?.localCalls[0]?.attempts
  expect(attempts).toMatchObject([
    {
      status: 'returned',
      reason: 'initial',
      approvalRequestId: request.id,
    },
  ])
  expect(attempts?.[0]?.resumedPauseId).not.toBe(pause.pauseId)
  expect(prepare).toHaveBeenCalledTimes(1)
  expect(execute).toHaveBeenCalledExactlyOnceWith(
    { requestId: '701' },
    expect.anything(),
    'operation-1',
  )
  expect(reconcile).not.toHaveBeenCalled()
  expect(model.doStreamCalls).toHaveLength(2)
  await expect(h.resumeSession(pause)).rejects.toBeInstanceOf(TurnConflictError)
})

it('流式输出期间关闭 Harness，保留片段并在原步骤重试，模型不接收半截回答', async () => {
  using db = new DatabaseSync(':memory:')
  const model = scriptedModel(() => [])
  const h = open(db, model)
  const session = await h.createSession({ profileId: 'p' })
  let close: Promise<void> | undefined
  const response = session.runTurn('请继续', {
    onText() { close = h.close() },
  })
  await expect(response).rejects.toThrow('Harness 已关闭')

  await close

  expect(db.prepare('SELECT reason FROM turns').get()?.reason).toBeNull()

  await using next = open(db, model)
  const pause = await getPause(next, session.id)
  assert.ok(pause?.reason === 'model-interruption')
  expect(pause.attemptCount).toBe(1)
  expect(await next.getTurns(session.id)).toEqual([])
  expect(model.doStreamCalls).toHaveLength(1)
  await next.resumeSession(pause)
  const [saved] = await next.getTurns(session.id)

  expect(saved?.reason).toBe('stop')
  expect(saved?.steps).toHaveLength(1)
  expect(saved?.steps[0]?.modelAttempts).toMatchObject([
    { status: 'interrupted', partialText: 'OK' },
    { status: 'responded' },
  ])
  expect(model.doStreamCalls[1]?.prompt).toEqual(model.doStreamCalls[0]?.prompt)
  expect(await next.getSessionState(session.id)).toEqual({ status: 'idle' })
})

it('响应已持久化但关闭轮次时退出，启动直接保存最终回答，无需再请求模型', async () => {
  using db = new DatabaseSync(':memory:')
  const model = scriptedModel(() => [])
  const h = open(db, model)
  const session = await h.createSession({ profileId: 'p' })

  failFinish(db)

  await expect(session.runTurn('测试')).rejects.toThrow('结束中断')

  await h.close()

  // 触发器仍在，补写结论时的存储错误应立即可见。
  {
    await using failed = open(db, model)
    expect(await failed.getSessionState(session.id)).toMatchObject({
      status: 'blocked',
      reason: 'repair-failed',
    })
    expect(await failed.getTurns(session.id)).toEqual([])
  }

  db.exec('DROP TRIGGER interrupt')

  await using next = open(db, model)
  expect(await next.getSessionState(session.id)).toEqual({ status: 'idle' })
  expect(await next.getTurns(session.id)).toMatchObject([
    { reason: 'stop', text: 'OK' },
  ])
  expect(model.doStreamCalls).toHaveLength(1)
})

it('同一步仅在显式接手时增加一次尝试，旧引用和并发重复请求均失效', async () => {
  using db = new DatabaseSync(':memory:')
  const [id] = await interruptModels(db, 1)
  assert.ok(id)
  const model = scriptedModel(() => [])

  const first = open(db, model)
  const pause = await getPause(first, id)
  assert.ok(pause?.reason === 'model-interruption')
  expect(pause.attemptCount).toBe(1)

  await expect(first.resumeSession(pause, {
    signal: AbortSignal.abort(),
  })).rejects.toThrow()
  expect(await getPause(first, id)).toEqual(pause)
  expect(model.doStreamCalls).toHaveLength(0)

  failSave(db)
  await expect(first.resumeSession(pause)).rejects.toThrow('中断模型保存')
  await first.close()
  db.exec('DROP TRIGGER interrupt')

  await using next = open(db, model)
  const pending = await getPause(next, id)
  assert.ok(pending?.reason === 'model-interruption')
  expect(pending.attemptCount).toBe(2)
  expect(pending.pauseId).not.toBe(pause.pauseId)
  await expect(next.resumeSession(pause)).rejects.toBeInstanceOf(TurnConflictError)
  expect(model.doStreamCalls).toHaveLength(1)

  const attempts = await Promise.allSettled([
    next.resumeSession(pending),
    next.resumeSession(pending),
  ])
  expect(attempts.map(item => item.status).sort()).toEqual(['fulfilled', 'rejected'])
  expect(model.doStreamCalls).toHaveLength(2)

  const [saved] = await next.getTurns(id)
  expect(saved?.steps).toHaveLength(1)
  expect(saved?.steps[0]?.modelAttempts.map(item => item.status))
    .toEqual(['interrupted', 'interrupted', 'responded'])
  expect(saved?.reason).toBe('stop')
})

it('启动期间可独立修复已取消和已完成的轮次，未保存的模型响应等待宿主继续', async () => {
  using db = new DatabaseSync(':memory:')
  const first = open(db, scriptedModel(() => []))
  const retry = await first.createSession({ profileId: 'p' })
  const cancel = await first.createSession({ profileId: 'p' })
  const finish = await first.createSession({ profileId: 'p' })

  failSave(db)
  await expect(retry.runTurn('继续')).rejects.toThrow('中断模型保存')
  const controller = new AbortController()
  await expect(cancel.runTurn('停止', {
    signal: controller.signal,
    onText: () => controller.abort(),
  })).rejects.toThrow('中断模型保存')
  db.exec('DROP TRIGGER interrupt')

  failFinish(db)
  await expect(finish.runTurn('完成')).rejects.toThrow('结束中断')
  db.exec('DROP TRIGGER interrupt')
  await first.close()

  const model = scriptedModel(() => [])
  await using next = open(db, model)

  expect(await next.getTurns(cancel.id)).toMatchObject([
    { reason: 'aborted' },
  ])
  expect(await next.getTurns(finish.id)).toMatchObject([
    { reason: 'stop' },
  ])
  expect(await next.getTurns(retry.id)).toEqual([])
  expect(await next.getSessionState(retry.id)).toMatchObject({
    status: 'paused',
    pause: { reason: 'model-interruption', status: 'ready' },
  })
  expect(model.doStreamCalls).toHaveLength(0)
})

it('多次重启、查看和打开会话均不改变暂停，只有显式选中的会话重试模型', async () => {
  using db = new DatabaseSync(':memory:')
  const ids = await interruptModels(db, 3)
  const model = scriptedModel(() => [])
  const first = open(db, model)
  const pauses = await Promise.all(ids.map(id => getPause(first, id)))
  await first.close()

  await using next = open(db, model)
  const sessions = await next.listSessions()
  expect(sessions.map(item => item.state.status)).toEqual(['paused', 'paused', 'paused'])
  for (const [index, id] of ids.entries()) {
    await expect(next.openSession(id)).rejects.toThrow()
    expect(await next.getTurns(id)).toEqual([])
    expect(await getPause(next, id)).toEqual(pauses[index])
  }

  expect(model.doStreamCalls).toHaveLength(0)
  const selected = pauses[2]
  assert.ok(selected?.reason === 'model-interruption')
  await next.resumeSession(selected)
  expect(model.doStreamCalls).toHaveLength(1)
  expect(model.doStreamCalls[0]?.prompt.at(-1)?.content).toEqual([
    { type: 'text', text: '2' },
  ])

  const cancelled = pauses[1]
  assert.ok(cancelled)
  await next.cancelTurn(cancelled)
  expect(await next.getTurns(cancelled.sessionId)).toMatchObject([
    {
      reason: 'aborted',
      steps: [
        {
          modelAttempts: [
            { status: 'interrupted', partialText: 'OK' },
          ],
        },
      ],
    },
  ])
  expect(model.doStreamCalls).toHaveLength(1)
})

it('用户取消后轮次结束写入失败，重启不再请求模型', async () => {
  using db = new DatabaseSync(':memory:')
  const model = scriptedModel(() => [])
  const h = open(db, model)
  const session = await h.createSession({ profileId: 'p' })

  failFinish(db)

  const controller = new AbortController()
  await expect(session.runTurn('停止', {
    signal: controller.signal,
    onText: () => controller.abort(),
  })).rejects.toThrow('结束中断')

  await h.close()

  db.exec('DROP TRIGGER interrupt')

  await using next = open(db, model)
  expect(await next.getTurns(session.id)).toMatchObject([
    { reason: 'aborted' },
  ])
  expect(model.doStreamCalls).toHaveLength(1)
})

it.each([false, true])('最后一步直答和未处理补充在响应事务内确定，重启保持原结论（有补充 %s）', async (withSupplement) => {
  using db = new DatabaseSync(':memory:')
  const model = scriptedModel(() => [])

  async function run(interrupt: boolean) {
    await using h = open(db, model)
    const session = await h.createSession({ profileId: 'p' })
    if (interrupt)
      failFinish(db)

    const handle = session.startTurn('总结')
    const delivery = withSupplement
      ? handle.steer('新增要求')
      : undefined
    if (interrupt) {
      await expect(handle.result).rejects.toThrow('结束中断')
      db.exec('DROP TRIGGER interrupt')
    }
    else {
      await handle.result
    }

    if (delivery)
      expect(await delivery).toEqual({ status: 'unused' })

    return session.id
  }

  const normal = await run(false)
  const interrupted = await run(true)
  await using next = open(db, model, 8)

  const expected = {
    text: 'OK',
    reason: withSupplement ? 'step-limit' : 'stop',
    unusedSupplementCount: withSupplement ? 1 : 0,
  }
  expect(await next.getTurns(normal)).toMatchObject([expected])
  expect(await next.getTurns(interrupted)).toMatchObject([expected])
  expect(model.doStreamCalls).toHaveLength(2)

  const reopened = await next.openSession(interrupted)
  await reopened.runTurn('继续')
  expect(JSON.stringify(model.doStreamCalls[2]?.prompt)).not.toContain('新增要求')
})

it('最后一步只读结果已保存，启动按原预算结束，无需解析 Profile 或刷新结果', async () => {
  using db = new DatabaseSync(':memory:')
  const model = toolModel('read')
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const { start, execute, resolveProfile } = readScenario(db, model)
  execute.mockImplementationOnce(async () => {
    entered.resolve()
    await release.promise
    return { type: 'text', value: '原快照' }
  })

  const h = start(1)
  const session = await h.createSession({ profileId: 'p' })
  failFinish(db)
  const task = session.startTurn('查询')
  const early = task.steer('追加说明')
  try {
    await entered.promise
    expect(await early).toEqual({ status: 'unused' })
    expect(await task.steer('迟到的补充')).toEqual({ status: 'not-active' })
  }
  finally {
    release.resolve()
    await expect(task.result).rejects.toThrow('结束中断')
    await h.close()
  }

  db.exec('DROP TRIGGER interrupt')
  resolveProfile.mockClear().mockRejectedValue(new Error('资源已停用'))
  await using next = start(5)
  expect(await next.getSessionState(session.id)).toEqual({ status: 'idle' })
  expect(await next.getTurns(session.id)).toMatchObject([
    {
      reason: 'step-limit',
      text: '',
      maxSteps: 1,
      unusedSupplementCount: 1,
      steps: [
        {
          localToolResults: [
            {
              output: { type: 'text', value: '原快照' },
            },
          ],
        },
      ],
    },
  ])
  expect(resolveProfile).not.toHaveBeenCalled()
  expect(execute).toHaveBeenCalledTimes(1)
  expect(model.doStreamCalls).toHaveLength(1)
})

it('最后一步 SDK 已回答无效调用，终态补写不调度本地工具', async () => {
  using db = new DatabaseSync(':memory:')
  const model = toolModel('missing')
  const h = open(db, model)
  const session = await h.createSession({ profileId: 'p' })
  failFinish(db)
  await expect(session.runTurn('越界')).rejects.toThrow('结束中断')
  await h.close()
  db.exec('DROP TRIGGER interrupt')

  await using next = open(db, model, 4)
  const [saved] = await next.getTurns(session.id)
  expect(saved?.reason).toBe('step-limit')
  expect(saved?.steps[0]).toMatchObject({
    model: {
      messages: [
        { role: 'assistant' },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'call-1',
              output: { type: 'error-text' },
            },
          ],
        },
      ],
    },
    localCalls: [],
    localToolResults: [],
  })
  expect(model.doStreamCalls).toHaveLength(1)
})

it.each([
  ['SDK 结果缺失', `
    DELETE FROM messages
    WHERE step_id = ? AND json_extract(message_json, '$.role') = 'tool'
  `],
  ['SDK 结果重复', `
    INSERT INTO messages (step_id, position, source, message_json)
    SELECT step_id, position + 1, source, message_json FROM messages
    WHERE step_id = ? AND json_extract(message_json, '$.role') = 'tool'
  `],
  ['SDK 结果与调用 ID 不符', `
    UPDATE messages SET message_json = json_set(message_json, '$.content[0].toolCallId', 'wrong')
    WHERE step_id = ? AND json_extract(message_json, '$.role') = 'tool'
  `],
  ['本地结果格式损坏', `
    UPDATE tool_calls SET model_visible_output_json = '{}' WHERE step_id = ?
  `],
  ['本地调用和模型消息不符', `
    UPDATE messages SET message_json = json_set(message_json, '$.content[0].input', json('{"n":2}'))
    WHERE step_id = ? AND json_extract(message_json, '$.role') = 'assistant'
  `],
  ['本地返回结果缺少尝试', `
    DELETE FROM tool_attempts WHERE step_id = ?
  `],
])('末步%s时仅阻止对应会话修复，其他会话完整保留两类结果', async (_, sql) => {
  using db = new DatabaseSync(':memory:')
  const model = batchModel([
    { toolName: 'read', input: {} },
    { toolName: 'missing', input: {} },
  ])
  const { start } = readScenario(db, model)
  const h = start(1)
  const damaged = await h.createSession({ profileId: 'p' })
  const intact = await h.createSession({ profileId: 'p' })
  failFinish(db)
  await expect(damaged.runTurn('查询')).rejects.toThrow('结束中断')
  await expect(intact.runTurn('查询')).rejects.toThrow('结束中断')
  await h.close()
  db.exec('DROP TRIGGER interrupt')

  const step = db.prepare(`
    SELECT s.id FROM steps s
    JOIN turns t ON t.id = s.turn_id
    WHERE t.session_id = ?
  `).get(damaged.id)
  assert.ok(typeof step?.id === 'number')
  expect(db.prepare(sql).run(step.id).changes).toBe(1)

  await using next = open(db, model)
  const state = await next.getSessionState(damaged.id)
  expect(state).toMatchObject({ status: 'blocked', reason: 'repair-failed' })
  expect((await next.listSessions()).find(item => item.id === damaged.id)?.state).toEqual(state)
  expect(await next.getTurns(damaged.id)).toEqual([])
  await expect(next.openSession(damaged.id)).rejects.toThrow()

  const [saved] = await next.getTurns(intact.id)
  expect(saved?.reason).toBe('step-limit')
  expect(saved?.steps[0]?.localCalls).toMatchObject([
    { toolName: 'read', outcome: 'returned' },
  ])
  expect(saved?.steps[0]?.model).toMatchObject({
    messages: [
      { role: 'assistant' },
      { role: 'tool' },
    ],
  })
  expect(model.doStreamCalls).toHaveLength(2)
})

it('审批前遗留的补充不会把末步正常答复改成达到上限', async () => {
  using db = new DatabaseSync(':memory:')
  const model = toolModel('read')
  const { start } = readScenario(db, model, 'ask')
  const h = start(2)
  const session = await h.createSession({ profileId: 'p' })
  const handle = session.startTurn('查询')
  const delivery = handle.steer('未使用')
  await handle.result
  expect(await delivery).toEqual({ status: 'unused' })

  const pause = await getPause(h, session.id)
  assert.ok(pause?.reason === 'tool-approval')
  const request = pause.calls[0]?.approvalRequest
  assert.ok(request)
  await h.decideApproval(pause, {
    id: request.id,
    decision: 'approved',
    decidedBy: 'alice',
  })

  failFinish(db)
  await expect(h.resumeSession(pause)).rejects.toThrow('结束中断')
  await h.close()
  db.exec('DROP TRIGGER interrupt')

  await using next = open(db, model)
  expect(await next.getTurns(session.id)).toMatchObject([
    {
      reason: 'stop',
      text: 'OK',
      unusedSupplementCount: 1,
    },
  ])
  expect(model.doStreamCalls).toHaveLength(2)
})

it('上一步已被模型消费，重试本步时保留前序结果与补充原文', async () => {
  using db = new DatabaseSync(':memory:')
  const model = scriptedModel(prompt => prompt.some(message => message.role === 'tool')
    ? []
    : [
        { toolName: 'read', input: {} },
      ])
  const { start, execute } = readScenario(db, model)
  const h = start(2)
  const session = await h.createSession({ profileId: 'p' })

  db.exec(`
    CREATE TEMP TRIGGER interrupt
    BEFORE UPDATE OF finish_reason ON steps
    WHEN NEW.step_no = 2
    BEGIN
      SELECT RAISE(ABORT, '第二步中断');
    END;
  `)

  const task = session.startTurn('读取')
  const delivery = task.steer('补充')
  await expect(task.result).rejects.toThrow('第二步中断')
  expect(await delivery).toEqual({ status: 'included', step: 2 })

  db.exec('DROP TRIGGER interrupt')
  await h.close()

  await using next = start(2)
  const pause = await getPause(next, session.id)
  assert.ok(pause?.reason === 'model-interruption')
  expect(pause.stepNo).toBe(2)
  expect(model.doStreamCalls).toHaveLength(2)
  await next.resumeSession(pause)
  const [saved] = await next.getTurns(session.id)

  expect(saved?.steps).toHaveLength(2)
  expect(saved?.steps[1]?.modelAttempts).toHaveLength(2)
  expect(model.doStreamCalls[2]?.prompt).toStrictEqual(model.doStreamCalls[1]?.prompt)
  expect(execute).toHaveBeenCalledTimes(1)
})

it('重启沿用读取快照，历史读取不能授权编辑，模型显式重读后才可提交新计划', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'snapshot-'))
  const file = join(root.path, 'config.ts')
  writeFileSync(file, 'const retries = 3')
  const workspace = await openWorkspace(root.path)
  const path = 'config.ts'
  const model = scriptedModel((prompt) => {
    const results = prompt.filter(item => item.role === 'tool')
    if (results.length === 0 || results.length === 2) {
      return [
        {
          toolName: 'read_file',
          input: { path },
        },
      ]
    }

    if (results.length === 1 || results.length === 3) {
      const oldText = results.length === 1
        ? 'retries = 3'
        : 'retries = 4'
      return [
        {
          toolName: 'edit_file',
          input: {
            path,
            edits: [
              { oldText, newText: 'retries = 5' },
            ],
          },
        },
      ]
    }

    return []
  })

  using db = new DatabaseSync(':memory:')

  function restart() {
    const h = createHarness({
      sessionCatalog: createSqliteSessionCatalog(db),
      models: [model],
      tools: fileTools,
      maxSteps: 5,

      async resolveProfile() {
        return {
          defaultModel: model,
          instructions: '修改配置',
          workspace,
          tools: { read_file: 'allow', edit_file: 'ask' },
        }
      },
    })

    return { ...h, [Symbol.asyncDispose]: h.close }
  }

  const h = restart()
  const session = await h.createSession({ profileId: 'p' })

  db.exec(`
    CREATE TEMP TRIGGER interrupt
    BEFORE INSERT ON steps
    WHEN NEW.step_no = 2
    BEGIN
      SELECT RAISE(ABORT, '中断');
    END;
  `)

  await expect(session.runTurn('改为 5')).rejects.toThrow('中断')

  db.exec('DROP TRIGGER interrupt')
  await h.close()
  writeFileSync(file, 'const retries = 4')

  await using next = restart()
  const interrupted = await getPause(next, session.id)
  assert.ok(interrupted?.reason === 'tool-interruption')
  expect(interrupted.calls[0]?.status).toBe('returned')
  expect(model.doStreamCalls).toHaveLength(1)
  await next.resumeSession(interrupted)
  const pause = await getPause(next, session.id)
  assert.ok(pause?.reason === 'tool-approval')
  expect(pause.stepNo).toBe(4)

  const approval = pause.calls[0]?.approvalRequest
  assert.ok(approval?.purpose === 'execute')
  const prompt = JSON.stringify(model.doStreamCalls[1]?.prompt)

  expect(prompt).toContain('retries = 3')
  expect(prompt).not.toContain('retries = 4')
  expect(JSON.stringify(model.doStreamCalls[2]?.prompt.at(-1))).toContain('read_file')
  expect(JSON.stringify(model.doStreamCalls[3]?.prompt.at(-1))).toContain('retries = 4')
  expect(readFileSync(file, 'utf8')).toBe('const retries = 4')

  await next.decideApproval(pause, {
    id: approval.id,
    decision: 'approved',
    decidedBy: 'alice',
  })

  expect(await next.resumeSession(pause)).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(readFileSync(file, 'utf8')).toBe('const retries = 5')

  const [saved] = await next.getTurns(session.id)
  const attempts = saved?.steps[0]?.localCalls[0]?.attempts

  expect(attempts).toMatchObject([
    {
      reason: 'initial',
      output: {
        value: { text: '1: const retries = 3' },
      },
    },
  ])
  expect(saved?.steps[1]?.localCalls[0]?.outcome).toBe('skipped')
  expect(saved?.steps[2]?.localToolResults[0]?.output).toMatchObject({
    value: { text: '1: const retries = 4' },
  })
  expect(model.doStreamCalls).toHaveLength(5)
})

it('旧工具调用表缺少模型可见结果字段时拒绝打开，已有数据保持原样', () => {
  using db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE tool_calls (call_id TEXT);
    INSERT INTO tool_calls VALUES ('old');
  `)
  expect(() => open(db, scriptedModel(() => []))).toThrow('旧版')
  expect(db.prepare('SELECT * FROM tool_calls').get()).toEqual({ call_id: 'old' })
})

it('旧版数据库明确拒绝打开且不改变已有数据', () => {
  using db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE steps(id INTEGER);
    INSERT INTO steps VALUES (27);
    CREATE TABLE turn_pauses(id TEXT);
  `)

  expect(() => open(db, scriptedModel(() => []))).toThrow('旧版')
  expect(db.prepare('SELECT id FROM steps').get()?.id).toBe(27)
})
