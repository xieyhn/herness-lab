import { DatabaseSync } from 'node:sqlite'
import { APICallError } from 'ai'
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test'
import { assert, expect, it, vi } from 'vitest'
import z from 'zod'
import { defineTool } from '../src/agent/tool-catalog.ts'
import * as localTools from '../src/agent/tools.ts'
import { createHarness } from '../src/harness.ts'
import { createSqliteSessionCatalog } from '../src/storage/sqlite-catalog.ts'
import { scriptedModel } from './model.ts'
import { emptyWorkspace } from './test-workspace.ts'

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
        workspace: await emptyWorkspace,
      }
    },
  })
  return { ...harness, [Symbol.asyncDispose]: harness.close }
}

it('模型直接答复时不调度本地工具，待处理的补充仅进入下一步一次', async () => {
  using dispatch = vi.spyOn(localTools, 'runLocalTools')
  using db = new DatabaseSync(':memory:')
  const model = scriptedModel(() => [])

  await using harness = open(db, model)
  const session = await harness.createSession({ profileId: 'demo' })
  const handle = session.startTurn('说明修改')
  const delivery = handle.steer('再列出受影响的文件')
  const turn = await handle.result

  expect(await delivery).toEqual({ status: 'included', step: 2 })
  expect(turn).toMatchObject({
    status: 'finished',
    reason: 'stop',
    unusedSupplementCount: 0,
  })
  expect(turn.steps.map(step => step.model.inputCount)).toEqual([1, 3])
  expect(dispatch).not.toHaveBeenCalled()
  expect(model.doStreamCalls).toHaveLength(2)

  const prompt = model.doStreamCalls[1]?.prompt
  expect(prompt?.map(message => message.role)).toEqual(['system', 'user', 'assistant', 'user'])
  expect(prompt?.at(-1)?.content).toEqual([
    { type: 'text', text: '再列出受影响的文件' },
  ])

  const [saved] = await harness.getTurns(session.id)
  expect(saved?.steps.map(step => step.localCalls)).toEqual([[], []])

  await session.runTurn('继续')

  expect(model.doStreamCalls[2]?.prompt.slice(0, -2)).toEqual(prompt)
})

it('本地调用之间含 SDK 参数错误时，当前请求、历史和分支均按原调用顺序回传', async () => {
  using db = new DatabaseSync(':memory:')
  const model = scriptedModel((prompt) => {
    if (prompt.some(message => message.role === 'tool'))
      return []

    return [1, 'invalid', 3].map(n => ({
      toolName: 'lookup',
      input: { n },
    }))
  })
  const executed: number[] = []
  const lookup = defineTool({
    description: '查询编号',
    inputSchema: z.object({
      n: z.number(),
    }),
    hasSideEffects: false,
    async execute({ n }) {
      executed.push(n)
      return {
        type: 'text',
        value: String(n),
      }
    },
  })
  const harness = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [model],
    tools: { lookup },
    async resolveProfile() {
      return {
        instructions: '测试混合结果',
        defaultModel: model,
        tools: { lookup: 'allow' },
        workspace: await emptyWorkspace,
      }
    },
  })
  await using runtime = { ...harness, [Symbol.asyncDispose]: harness.close }
  const session = await runtime.createSession({ profileId: 'demo' })
  await session.runTurn('查询编号')

  const [saved] = await runtime.getTurns(session.id)
  const step = saved?.steps[0]
  assert.ok(saved && step?.model.status === 'responded')
  expect(step.model.messages.at(-1)).toMatchObject({
    role: 'tool',
    content: [
      {
        toolCallId: 'call-2',
        output: { type: 'error-text' },
      },
    ],
  })
  expect(step.localToolResults.map(result => result.toolCallId)).toEqual(['call-1', 'call-3'])

  const branch = await runtime.forkSession(session.id, saved.id)
  await session.runTurn('继续')
  await branch.runTurn('继续分支')

  expect(executed).toEqual([1, 3])
  expect(model.doStreamCalls).toHaveLength(4)
  for (const { prompt } of model.doStreamCalls.slice(1)) {
    expect(prompt.filter(message => message.role === 'tool')).toMatchObject([
      {
        content: [
          {
            toolCallId: 'call-1',
            output: { type: 'text', value: '1' },
          },
          {
            toolCallId: 'call-2',
            output: { type: 'error-text' },
          },
          {
            toolCallId: 'call-3',
            output: { type: 'text', value: '3' },
          },
        ],
      },
    ])
  }
})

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

  await harness.close()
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
  await harness.close()

  const next = scriptedModel(() => [])
  await using reader = open(db, next)
  const reopened = await reader.openSession(session.id)
  await reopened.runTurn('新问题')
  const prompt = next.doStreamCalls[0]?.prompt
  expect(prompt?.map(item => item.role)).toEqual(['system', 'user'])
  expect(JSON.stringify(prompt)).not.toContain('未回答的问题')
})
