import type { ToolContext } from '../src/agent/tool-catalog.ts'
import { once } from 'node:events'
import { afterEach, assert, expect, it, vi } from 'vitest'
import { createToolStateStore } from '../src/agent/tool-catalog.ts'
import { webSearch } from '../src/tools/web-search.ts'
import { emptyWorkspace } from './test-workspace.ts'

const query = 'site:example.com "升级指南"'
const apiKey = 'test-search-credential'
const page = {
  title: '升级指南',
  url: 'https://example.com/guide',
  snippet: '短摘要',
  summary: '长摘要',
  content: '第一行\n第二行',
  date: null,
  site_name: null,
}

async function setup() {
  const request = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', request)
  vi.stubEnv('DEEPSEEK_API_KEY', apiKey)
  const controller = new AbortController()
  const context: ToolContext = {
    workspace: await emptyWorkspace,
    getHarnessToolState: createToolStateStore(),
    getSessionToolState: createToolStateStore(),
    sessionId: 'session-private',
    profileId: 'profile-private',
    signal: controller.signal,
  }

  return {
    request,
    controller,
    search: () => webSearch.execute({ query }, context),
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

it('只接收检索词，按 Unicode 码点限制长度，服务参数由宿主控制', () => {
  const schema = webSearch.inputSchema
  const longest = '🔎'.repeat(10_000)
  expect(schema.parse({ query: `  ${query}  ` })).toEqual({ query })
  expect(schema.safeParse({ query: longest }).success).toBe(true)
  for (const input of [
    { query: '\n  ' },
    { query: '\uD800' },
    { query: `${longest}字` },
    { query, count: 50 },
    { query, need_content: false },
    { query, ori_question: '会话原文' },
    { query, localization: '127.0.0.1' },
    { query, url: 'https://example.org' },
  ])
    expect(schema.safeParse(input).success).toBe(false)
})

it('请求只发送检索词和固定搜索参数，空结果是正常响应', async () => {
  const { request, search } = await setup()
  request.mockResolvedValue(Response.json({ type: 'text', results: [] }))

  const output = await search()

  expect(request).toHaveBeenCalledTimes(1)
  const [args] = request.mock.calls
  assert.ok(args)
  const sent = new Request(...args)
  expect(sent.url).toBe('https://api.deepseek.com/v1/tools/search')
  expect(sent.method).toBe('POST')
  expect(sent.redirect).toBe('error')
  expect(sent.headers.get('authorization')).toBe(`Bearer ${apiKey}`)
  expect(sent.headers.get('content-type')).toContain('application/json')
  expect(await sent.json()).toEqual({
    query,
    count: 5,
    need_content: true,
  })
  expect(output).toMatchObject({
    type: 'json',
    value: {
      query,
      searchedAt: expect.any(String),
      sources: [],
      documents: [],
    },
  })
  expect(JSON.stringify(output)).not.toContain(apiKey)
})

it('缺少正文时仅保留来源与摘要，其余正文仍按来源编号关联', async () => {
  const { request, search } = await setup()
  request.mockResolvedValue(Response.json({
    type: 'text',
    results: [
      { ...page, url: 'https://example.com/a', content: '' },
      { ...page, site_name: '示例网站' },
      {
        ...page,
        url: 'https://example.com/b',
        snippet: '',
        content: ' \n ',
      },
    ],
  }))

  const output = await search()

  expect(output).toMatchObject({
    type: 'json',
    value: {
      sources: [
        {
          id: 1,
          url: 'https://example.com/a',
          snippet: page.snippet,
          hasContent: false,
        },
        {
          id: 2,
          url: page.url,
          title: page.title,
          siteName: '示例网站',
          hasContent: true,
        },
        {
          id: 3,
          url: 'https://example.com/b',
          snippet: page.summary,
          hasContent: false,
        },
      ],
      documents: [
        { sourceId: 2, content: page.content },
      ],
    },
  })
  expect(request).toHaveBeenCalledTimes(1)
})

it('未配置密钥时不发请求', async () => {
  const { request, search } = await setup()
  vi.stubEnv('DEEPSEEK_API_KEY', undefined)

  expect(await search()).toMatchObject({ type: 'error-text' })
  expect(request).not.toHaveBeenCalled()
})

it.each([
  [401, '鉴权'],
  [402, '余额'],
  [429, '频繁'],
  [503, '不可用'],
] as const)('搜索收到 HTTP %i，给出原因，不自动重试或转发响应正文', async (status, reason) => {
  const { request, search } = await setup()
  request.mockResolvedValue(new Response(apiKey, { status }))

  const output = await search()

  assert.ok(output.type === 'error-text')
  expect(output.value).toContain(reason)
  expect(output.value).not.toContain(apiKey)
  expect(request).toHaveBeenCalledTimes(1)
})

function invalidPage(fields: Record<string, unknown>): Response {
  return Response.json({
    type: 'text',
    results: [
      {
        ...page,
        ...fields,
      },
    ],
  })
}

it.each([
  [
    '无效 JSON',
    new Response(apiKey),
  ],
  [
    '错误的结果类型',
    Response.json({ type: 'text_to_image', results: [] }),
  ],
  [
    '错误的正文格式',
    invalidPage({
      content: [apiKey],
    }),
  ],
  [
    '非网页链接',
    invalidPage({ url: 'file:///example' }),
  ],
  [
    '带凭据的链接',
    invalidPage({ url: `https://user:${apiKey}@example.com` }),
  ],
] as const)('%s 不能作为搜索证据', async (_, response) => {
  const { request, search } = await setup()
  request.mockResolvedValue(response)

  const output = await search()

  expect(output.type).toBe('error-text')
  expect(JSON.stringify(output)).not.toContain(apiKey)
  expect(request).toHaveBeenCalledTimes(1)
})

it('网络异常时不回显底层异常或重试', async () => {
  const { request, search } = await setup()
  request.mockRejectedValue(new Error(apiKey))

  const output = await search()

  expect(output.type).toBe('error-text')
  expect(JSON.stringify(output)).not.toContain(apiKey)
  expect(request).toHaveBeenCalledTimes(1)
})

it('取消正在执行的搜索会通知底层请求并停止，不再发起搜索', async () => {
  const { request, search, controller } = await setup()
  const started = Promise.withResolvers<AbortSignal>()
  request.mockImplementation(async (...args) => {
    const { signal } = new Request(...args)
    started.resolve(signal)
    await once(signal, 'abort')
    throw signal.reason
  })

  const pending = search()
  const signal = await started.promise
  controller.abort(new Error('private-reason'))

  expect(signal.aborted).toBe(true)
  const output = await pending
  expect(output.type).toBe('error-text')
  expect(JSON.stringify(output)).not.toContain('private-reason')
  expect(request).toHaveBeenCalledTimes(1)
})

it('请求已被取消时不会发出搜索', async () => {
  const { request, controller, search } = await setup()
  controller.abort()

  expect(await search()).toMatchObject({ type: 'error-text' })
  expect(request).not.toHaveBeenCalled()
})

it('等待响应正文时超时，中止请求并报告超时，不据此判定没有匹配结果', async () => {
  const { request, search } = await setup()
  const timeout = new AbortController()
  using deadline = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal)
  request.mockImplementation(async (_url, options) => {
    const response = Response.json({ type: 'text', results: [] })
    vi.spyOn(response, 'json').mockImplementation(async () => {
      timeout.abort()
      options?.signal?.throwIfAborted()
      return { type: 'text', results: [] }
    })
    return response
  })

  const output = await search()

  expect(deadline).toHaveBeenCalledWith(30_000)
  expect(output).toEqual({
    type: 'error-text',
    value: expect.stringContaining('超时'),
  })
  expect(request).toHaveBeenCalledTimes(1)
})
