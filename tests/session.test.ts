import { DatabaseSync } from 'node:sqlite'
import { MockLanguageModelV4 } from 'ai/test'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createHarness } from '../src/harness.ts'
import { createSqliteSessionCatalog } from '../src/storage/sqlite-catalog.ts'
import { scriptedModel } from './model.ts'
import { emptyWorkspace } from './test-workspace.ts'

async function setup() {
  const db = new DatabaseSync(':memory:')
  const model = scriptedModel(() => [])
  const alternate = new MockLanguageModelV4({
    modelId: 'alternate',
    doStream: scriptedModel(() => []).doStream,
  })
  const sessionCatalog = createSqliteSessionCatalog(db)
  const harness = createHarness({
    sessionCatalog,
    models: [model, alternate],
    tools: {},
    async resolveProfile() {
      return {
        instructions: '测试',
        workspace: await emptyWorkspace,
        tools: {},
        defaultModel: model,
        additionalModels: [alternate],
      }
    },
  })

  onTestFinished(async () => {
    try {
      await harness.close()
    }
    finally {
      db.close()
    }
  })

  const session = await harness.createSession({ profileId: 'demo' })
  return {
    session,
    harness,
    model,
    alternate,
    sessionCatalog,
  }
}

it('打开期间回收会话会拒绝原请求，后续并发打开只重新读取一次', async () => {
  const { session, harness, sessionCatalog } = await setup()
  await harness.releaseSession(session.id)
  const open = vi.spyOn(sessionCatalog, 'open')
  const interrupted = harness.openSession(session.id)
  const release = harness.releaseSession(session.id)
  const first = harness.openSession(session.id)
  const second = harness.openSession(session.id)

  await expect(interrupted).rejects.toThrow('会话在打开期间已释放')
  await release
  expect(await first).toBe(await second)
  expect(open).toHaveBeenCalledTimes(2)
})

it('关闭 Harness 时等待会话读取结束，拒绝正在打开和之后的请求', async () => {
  const { session, harness, sessionCatalog } = await setup()
  await harness.releaseSession(session.id)
  const read = sessionCatalog.open
  const gate = Promise.withResolvers<void>()
  const events: string[] = []
  sessionCatalog.open = async (id) => {
    await gate.promise
    const result = await read(id)
    events.push('读取')
    return result
  }
  const opening = harness.openSession(session.id)
  const closing = harness.close().then(() => events.push('关闭'))
  gate.resolve()
  await expect(opening).rejects.toThrow('Harness 已关闭')
  await closing
  expect(events).toEqual(['读取', '关闭'])
  await expect(harness.openSession(session.id)).rejects.toThrow('Harness 已关闭')
})

it('模型已返回但轮次尚未提交时收到取消，返回值与历史都保留回答并以 aborted 结束', async () => {
  const { session, harness, sessionCatalog, model } = await setup()
  await harness.releaseSession(session.id)

  const controller = new AbortController()
  const opening = await sessionCatalog.open(session.id)
  const createRecorder = opening.store.createTurnRecorder
  opening.store.createTurnRecorder = (...args) => {
    const recorder = createRecorder(...args)
    const finish = recorder.finish
    recorder.finish = (turn) => {
      controller.abort()
      return finish(turn)
    }
    return recorder
  }
  vi.spyOn(sessionCatalog, 'open').mockResolvedValueOnce(opening)

  const reopened = await harness.openSession(session.id)
  const turn = await reopened.runTurn('提问', { signal: controller.signal })

  expect(turn).toMatchObject({ status: 'finished', reason: 'aborted', text: 'OK' })
  expect(await harness.getTurns(session.id)).toMatchObject([
    { reason: 'aborted', text: 'OK' },
  ])
  expect(await harness.getSessionState(session.id)).toEqual({ status: 'idle' })
  expect(model.doStreamCalls).toHaveLength(1)
})

it('轮次按出队时选定的模型执行，切换前后的结果和历史保留各自的模型', async () => {
  const { session, harness, model, alternate } = await setup()
  const first = session.runTurn('切换前')
  const change = session.selectModel(alternate)
  const second = session.startTurn('切换后')
  const [before, , after] = await Promise.all([first, change, second.result])

  expect(before.model.modelId).toBe(model.modelId)
  expect(after.model.modelId).toBe(alternate.modelId)
  expect(model.doStreamCalls).toHaveLength(1)
  expect(alternate.doStreamCalls).toHaveLength(1)
  expect(alternate.doStreamCalls[0]?.prompt.at(-1)).toMatchObject({
    role: 'user',
    content: [
      { type: 'text', text: '切换后' },
    ],
  })
  const history = await harness.getTurns(session.id)
  expect(history.map(turn => turn.model)).toEqual([before.model, after.model])
})

it('切换失败时拒绝依赖这次切换的轮次，下一次切换和提问仍能执行', async () => {
  const { session, harness, model, alternate } = await setup()
  const change = session.selectModel(new MockLanguageModelV4({ modelId: 'missing' }))
  const skipped = session.startTurn('不得使用旧模型')
  const retry = session.selectModel(alternate)
  const next = session.runTurn('再次提问')

  await Promise.all([
    expect(change).rejects.toThrow('当前 Profile 不允许使用该模型'),
    expect(skipped.result).rejects.toThrow('模型切换失败'),
    retry,
    expect(next).resolves.toMatchObject({
      status: 'finished',
      model: { modelId: alternate.modelId },
    }),
  ])
  expect(await skipped.steer('迟到的补充')).toEqual({ status: 'not-active' })
  expect(model.doStreamCalls).toHaveLength(0)
  expect(alternate.doStreamCalls).toHaveLength(1)
  expect((await harness.getTurns(session.id)).map(turn => turn.userMessage.content)).toEqual(['再次提问'])
})

it('关闭时等目录操作结束再释放执行权，重复关闭与之后的命令共享同一状态', async () => {
  const { session, harness, sessionCatalog } = await setup()
  const gate = Promise.withResolvers<void>()
  const rename = sessionCatalog.rename
  sessionCatalog.rename = async (id, title) => {
    await gate.promise
    await rename(id, title)
  }

  const renaming = harness.renameSession(session.id, '结束前改名')
  const closing = harness.close()
  expect(harness.close()).toBe(closing)
  try {
    await expect(harness.listSessions()).rejects.toThrow('Harness 已关闭')
    await expect(harness.renameSession(session.id, '关闭后改名')).rejects.toThrow('Harness 已关闭')
    expect(() => sessionCatalog.acquireRuntime(() => undefined)).toThrow('正在被其他 Harness 使用')
  }
  finally {
    gate.resolve()
    await Promise.all([renaming, closing])
  }

  const [item] = await sessionCatalog.list()
  expect(item?.title).toBe('结束前改名')
})
