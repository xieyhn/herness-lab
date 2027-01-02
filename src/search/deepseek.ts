import z from 'zod'

const endpoint = 'https://api.deepseek.com/v1/tools/search'
const timeoutMs = 30_000

const sourceUrl = z.string().refine((value) => {
  const url = URL.parse(value)
  if (!url || url.username || url.password)
    return false
  return url.protocol === 'https:' || url.protocol === 'http:'
})

const searchPage = z.object({
  title: z.string(),
  url: sourceUrl,
  site_name: z.string().nullable(),
  date: z.string().nullable(),
  snippet: z.string(),
  summary: z.string(),
  content: z.string(),
}).transform(page => ({
  title: page.title,
  url: page.url,
  siteName: page.site_name,
  publishedAt: page.date,
  snippet: page.snippet.trim() || page.summary,
  content: page.content,
}))

const textSearch = z.object({
  type: z.literal('text'),
  results: z.array(searchPage),
})

type SearchResponse
  = { status: 'success', results: z.output<typeof searchPage>[] }
    | { status: 'failed', message: string }

function httpFailure(status: number): string {
  switch (status) {
    case 400:
    case 413:
      return '搜索服务未接受请求，请检查检索词。'
    case 401:
    case 403:
      return '搜索服务鉴权失败，请联系宿主检查搜索凭据和权限。'
    case 402:
      return '搜索服务余额不足，请联系宿主处理。'
    case 429:
      return '搜索请求过于频繁，请稍后再试。'
    case 408:
    case 504:
      return '搜索服务响应超时，未取得搜索结果。'
    default:
      return '搜索服务暂时不可用，未取得搜索结果。'
  }
}

export async function searchDeepSeek(query: string, signal: AbortSignal): Promise<SearchResponse> {
  if (signal.aborted)
    return { status: 'failed', message: '搜索已取消，请求未发送。' }

  const key = process.env.DEEPSEEK_API_KEY?.trim()
  if (!key)
    return { status: 'failed', message: '宿主未配置搜索凭据，请求未发送。' }

  const timeout = AbortSignal.timeout(timeoutMs)
  const requestSignal = AbortSignal.any([signal, timeout])
  let data: unknown

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: requestSignal,
      headers: {
        'Authorization': `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        query,
        count: 5,
        need_content: true,
      }),
    })

    if (!response.ok) {
      await response.body?.cancel()
      return {
        status: 'failed',
        message: httpFailure(response.status),
      }
    }

    data = await response.json()
    requestSignal.throwIfAborted()
  }
  catch (error) {
    if (signal.aborted)
      return { status: 'failed', message: '搜索已取消，请求可能已发出。' }
    if (timeout.aborted)
      return { status: 'failed', message: '搜索超时，请求可能已发出，未取得搜索结果。' }
    if (error instanceof SyntaxError)
      return { status: 'failed', message: '搜索服务返回的内容无法解析。' }

    return { status: 'failed', message: '搜索连接异常，未取得搜索结果。' }
  }

  const parsed = textSearch.safeParse(data)
  if (!parsed.success)
    return { status: 'failed', message: '搜索服务返回的数据格式异常，无法确认搜索结果。' }

  return {
    status: 'success',
    results: parsed.data.results,
  }
}
