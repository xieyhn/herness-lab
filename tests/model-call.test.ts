import { DatabaseSync } from 'node:sqlite'
import { APICallError } from 'ai'
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test'
import { assert, expect, it } from 'vitest'
import { createHarness } from '../src/harness.ts'
import { createSqliteSessionCatalog } from '../src/storage/sqlite-catalog.ts'
import { scriptedModel } from './model.ts'

function open(db: DatabaseSync, model: MockLanguageModelV4) {
  const harness = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [model],
    tools: {},
    async resolveProfile() {
      return {
        instructions: '测试模型调用',
        defaultModel: model,
        tools: {},
        resource: {},
      }
    },
  })
  return { ...harness, [Symbol.asyncDispose]: harness.close }
}

it.each(['aborted', 'request-failed'] as const)('流式输出中断（%s）仅回放一次已生成的文本', async (status) => {
  const controller = new AbortController()
  const model = new MockLanguageModelV4({
    doStream: {
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: '部分回答' },
        {
          type: 'error',
          error: new APICallError({
            message: '内部异常信息',
            url: 'https://example.invalid',
            requestBodyValues: {},
            statusCode: 503,
          }),
        },
      ]),
    },
  })
  using db = new DatabaseSync(':memory:')
  await using harness = open(db, model)
  const session = await harness.createSession({ profileId: 'demo' })
  const turn = await session.runTurn('提问', {
    signal: controller.signal,
    onText() {
      if (status === 'aborted')
        controller.abort()
    },
  })

  expect(turn).toMatchObject({ status: 'finished', reason: status, text: '部分回答' })
  const step = turn.steps[0]
  assert.ok(step)
  expect(step.model).toStrictEqual({
    status,
    inputCount: 1,
    text: '部分回答',
    ...(status === 'request-failed' && { httpStatus: 503 }),
  })
  expect(step.localToolResults).toEqual([])
  const [saved] = await harness.getTurns(session.id)
  expect(saved?.steps[0]?.model).toStrictEqual(step.model)
  expect(saved?.steps[0]?.localCalls).toEqual([])

  await harness.releaseSession(session.id)
  const next = scriptedModel(() => [])
  await using reader = open(db, next)
  const reopened = await reader.openSession(session.id)
  expect(await reopened.runTurn('继续')).toMatchObject({ status: 'finished', reason: 'stop' })
  const prompt = next.doStreamCalls[0]?.prompt
  expect(prompt?.filter(message => message.role === 'assistant')).toMatchObject([
    {
      content: [
        { type: 'text', text: '部分回答' },
      ],
    },
  ])
  expect(JSON.stringify(prompt)).not.toContain('内部异常信息')
})

it('未输出文本的请求失败不会把空消息或未回答的问题加入后续上下文', async () => {
  const model = new MockLanguageModelV4({
    doStream: {
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        {
          type: 'error',
          error: new Error('无可用响应'),
        },
      ]),
    },
  })
  using db = new DatabaseSync(':memory:')
  await using harness = open(db, model)
  const session = await harness.createSession({ profileId: 'demo' })
  const turn = await session.runTurn('未回答的问题')
  expect(turn.steps[0]?.model).toStrictEqual({ status: 'request-failed', inputCount: 1, text: '' })
  expect((await harness.getTurns(session.id))[0]?.steps[0]?.model).toStrictEqual(turn.steps[0]?.model)
  await harness.releaseSession(session.id)

  const next = scriptedModel(() => [])
  await using reader = open(db, next)
  const reopened = await reader.openSession(session.id)
  await reopened.runTurn('新问题')
  const prompt = next.doStreamCalls[0]?.prompt
  expect(prompt?.map(item => item.role)).toEqual(['system', 'user'])
  expect(JSON.stringify(prompt)).not.toContain('未回答的问题')
})
