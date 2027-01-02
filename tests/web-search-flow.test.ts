import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, assert, beforeEach, expect, it, vi } from 'vitest'
import z from 'zod'
import { createHarness } from '../src/harness.ts'
import { createSqliteSessionCatalog } from '../src/storage/sqlite-catalog.ts'
import { webSearch } from '../src/tools/web-search.ts'
import { scriptedModel, toolModel } from './model.ts'
import { getPause } from './pause.ts'
import { emptyWorkspace } from './test-workspace.ts'

const query = '依赖升级指南 site:example.org'
const url = 'https://example.org/migration'
const quote = '升级前必须先导出原有配置。'
const padding = '说明📖'.repeat(1000)
const apiKey = 'fixture-search-key'
const request = vi.fn<typeof fetch>()

beforeEach(() => {
  vi.stubEnv('DEEPSEEK_API_KEY', apiKey)
  vi.stubGlobal('fetch', request)
  request.mockReset().mockImplementation(async () => Response.json({
    type: 'text',
    results: [
      {
        title: '升级指南',
        url,
        snippet: '主要变化',
        summary: '配置格式有变更。',
        content: padding + quote + padding,
        date: null,
        site_name: null,
      },
    ],
  }))
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

function openSearch(
  db: DatabaseSync,
  permission: 'allow' | 'ask' | 'deny',
  model = toolModel('web_search', { query }),
) {
  const harness = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [model],
    tools: { web_search: webSearch },
    maxToolOutputChars: 1200,
    async resolveProfile() {
      return {
        workspace: await emptyWorkspace,
        defaultModel: model,
        instructions: '核对升级文档',
        tools: { web_search: permission },
      }
    },
  })

  return { ...harness, model, [Symbol.asyncDispose]: harness.close }
}

function lastSearchFeedback(model: ReturnType<typeof toolModel>) {
  const message = model.doStreamCalls.at(-1)?.prompt.at(-1)
  assert.ok(message?.role === 'tool')
  const [result] = message.content
  assert.ok(result?.type === 'tool-result' && result.toolName === 'web_search')
  return result.output
}

async function reviewSearch(
  h: ReturnType<typeof openSearch>,
  sessionId: string,
  decision: 'approved' | 'rejected',
) {
  const pause = await getPause(h, sessionId)
  assert.ok(pause?.reason === 'tool-approval')
  const [call] = pause.calls
  assert.ok(call?.approvalRequest?.purpose === 'execute')
  expect(call.input).toEqual({ query })
  expect(JSON.stringify(pause)).not.toContain(apiKey)
  expect(request).not.toHaveBeenCalled()

  await h.decideApproval(pause, {
    id: call.approvalRequest.id,
    decision,
    decidedBy: 'reviewer',
  })
  expect(request).not.toHaveBeenCalled()
  return pause
}

it.each(['deny', 'ask'] as const)('权限为 %s 且搜索被拒绝时不外发，模型收到拒绝结果后继续', async (policy) => {
  using db = new DatabaseSync(':memory:')
  await using h = openSearch(db, policy)
  const session = await h.createSession({ profileId: 'project' })
  let turn = await session.runTurn('查找升级指南')
  if (policy === 'ask') {
    const pause = await reviewSearch(h, session.id, 'rejected')
    turn = await h.resumeSession(pause)
  }

  expect(turn).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(request).not.toHaveBeenCalled()
  expect(db.prepare('SELECT 1 FROM tool_attempts').get()).toBeUndefined()
  expect(lastSearchFeedback(h.model)).toEqual({
    type: 'error-text',
    value: policy === 'ask'
      ? '用户拒绝了本次操作，操作未执行。'
      : '当前请求不允许执行该操作',
  })
})

it('批准后只外发一次，重开文件库后模型使用历史引用搜索并读取网页正文', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'web-search-'))
  const file = join(root.path, 'history.sqlite')

  async function firstRun(): Promise<string> {
    using db = new DatabaseSync(file)
    await using h = openSearch(db, 'ask')
    const session = await h.createSession({ profileId: 'project' })
    await session.runTurn('为内部工单查找公开的升级指南')
    const pause = await reviewSearch(h, session.id, 'approved')
    const turn = await h.resumeSession(pause)
    expect(turn).toMatchObject({ status: 'finished', reason: 'stop' })
    expect(request).toHaveBeenCalledTimes(1)
    const body = request.mock.calls[0]?.[1]?.body
    assert.ok(typeof body === 'string')
    expect(body).toContain(query)
    expect(body).not.toContain('内部工单')
    return pause.sessionId
  }

  const sessionId = await firstRun()
  vi.stubEnv('DEEPSEEK_API_KEY', undefined)
  using db = new DatabaseSync(file)
  const model = scriptedModel((prompt) => {
    const previous = prompt.find(message => message.role === 'tool')?.content[0]
    assert.ok(previous?.type === 'tool-result' && previous.output.type === 'json')
    const { resultId } = z.object({
      resultId: z.uuid(),
    }).parse(previous.output.value)

    const last = prompt.at(-1)
    if (last?.role === 'user') {
      return [
        {
          toolName: 'search_tool_output',
          input: { resultId, query: '升级前' },
        },
      ]
    }

    const match = last?.role === 'tool'
      ? last.content[0]
      : undefined
    if (match?.type !== 'tool-result' || match.toolName !== 'search_tool_output')
      return []
    assert.ok(match.output.type === 'json')
    const { matches: [{ offset }] } = z.object({
      matches: z.tuple([
        z.object({
          offset: z.int(),
        }),
      ]),
    }).parse(match.output.value)

    return [
      {
        toolName: 'read_tool_output',
        input: { resultId, offset, limit: quote.length },
      },
    ]
  })
  await using h = openSearch(db, 'allow', model)
  const session = await h.openSession(sessionId)
  const turn = await session.runTurn('请给出升级前注意事项的原文和出处')

  expect(turn).toMatchObject({ status: 'finished', reason: 'stop' })
  const history = JSON.stringify(model.doStreamCalls[0]?.prompt)
  expect(history).toContain(url)
  expect(history).not.toContain(quote)
  expect(model.doStreamCalls[2]?.prompt.at(-1)).toMatchObject({
    role: 'tool',
    content: [
      {
        toolName: 'read_tool_output',
        output: {
          type: 'json',
          value: { text: quote },
        },
      },
    ],
  })
  expect(request).toHaveBeenCalledTimes(1)
  expect(db.prepare('SELECT id FROM tool_outputs').all()).toHaveLength(1)
})

it('搜索已发出但回执写入失败，重启继续时记录未知结果，不重放请求', async () => {
  using db = new DatabaseSync(':memory:')
  async function interrupt(): Promise<string> {
    await using first = openSearch(db, 'allow')
    const session = await first.createSession({ profileId: 'project' })
    db.exec(`
      CREATE TEMP TRIGGER interrupt BEFORE UPDATE OF status ON tool_calls
      WHEN NEW.status = 'returned'
      BEGIN SELECT RAISE(ABORT, '回执丢失'); END;
    `)
    await expect(session.runTurn('查询')).rejects.toThrow('回执丢失')
    db.exec('DROP TRIGGER interrupt')
    return session.id
  }

  const id = await interrupt()
  expect(request).toHaveBeenCalledTimes(1)

  await using h = openSearch(db, 'allow')
  const pause = await getPause(h, id)
  assert.ok(pause?.reason === 'tool-interruption')
  const turn = await h.resumeSession(pause)

  expect(turn).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(request).toHaveBeenCalledTimes(1)
  const [saved] = await h.getTurns(id)
  expect(saved?.steps[0]?.localCalls[0]?.outcome).toBe('unresolved')
  expect(db.prepare('SELECT id FROM tool_outputs').all()).toEqual([])
  expect(lastSearchFeedback(h.model)).toMatchObject({
    type: 'error-text',
    value: expect.stringContaining('无法确认'),
  })
})

it('服务不可用时把错误交回模型，不把凭据和原始响应写入历史', async () => {
  request.mockResolvedValueOnce(new Response('internal-diagnostic', { status: 503 }))
  using db = new DatabaseSync(':memory:')
  await using h = openSearch(db, 'allow')
  const session = await h.createSession({ profileId: 'project' })
  const turn = await session.runTurn('查询')

  expect(turn).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(request).toHaveBeenCalledTimes(1)
  expect(lastSearchFeedback(h.model)).toMatchObject({
    type: 'error-text',
    value: expect.stringContaining('不可用'),
  })
  for (const data of [h.model.doStreamCalls, await h.getTurns(session.id)]) {
    const json = JSON.stringify(data)
    expect(json).not.toContain(apiKey)
    expect(json).not.toContain('internal-diagnostic')
  }
})

it('用户取消时中止已发出的搜索，不再请求模型', async () => {
  const controller = new AbortController()
  request.mockImplementationOnce(async (_url, options) => {
    controller.abort()
    options?.signal?.throwIfAborted()
    throw new Error('请求未收到取消信号')
  })
  using db = new DatabaseSync(':memory:')
  await using h = openSearch(db, 'allow')
  const session = await h.createSession({ profileId: 'project' })
  const turn = await session.runTurn('查询', { signal: controller.signal })

  expect(turn).toMatchObject({ status: 'finished', reason: 'aborted' })
  expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
  expect(h.model.doStreamCalls).toHaveLength(1)
})
