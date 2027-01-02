import type { ToolOutput } from './tool-catalog.ts'
import type { OriginalOutput, OutputQueryName, ToolOutputReader } from './tool-output.ts'
import z from 'zod'
import { countChars, fitsToolOutput } from './tool-output.ts'

const range = {
  resultId: z.string().min(1),
  offset: z.int().nonnegative().optional(),
  limit: z.int().positive().optional(),
}

const readInput = z.strictObject(range)
const searchInput = z.strictObject({
  ...range,
  query: z.string().min(1).refine(text => text.isWellFormed()),
})

const maxMatches = 50
const contextChars = 32

function unavailable(): ToolOutput {
  return {
    type: 'error-text',
    value: '无法查询该结果。read_tool_output 和 search_tool_output 的结果不能再次读取或搜索。请使用当前会话中其他工具返回的原始 resultId，不能使用调用 ID。',
  }
}

function outsideResult(totalChars: number): ToolOutput {
  return { type: 'error-text', value: `offset 超出原文范围，请使用 0 到 ${totalChars} 之间的字符位置。` }
}

function tooLarge(action: '读取' | '搜索'): ToolOutput {
  const hint = action === '读取'
    ? '减小 limit 分次读取'
    : '减小 limit 或缩短搜索词'
  return {
    type: 'error-text',
    value: `本次${action}结果会超过输出上限，已拒绝请求。请保留原 resultId，${hint}后重试。`,
  }
}

function stringIndex(text: string, offset: number): number {
  let index = 0
  for (const character of text) {
    if (offset === 0)
      break
    index += character.length
    offset--
  }
  return index
}

function readOutput(input: z.infer<typeof readInput>, result: OriginalOutput, maxChars: number): ToolOutput {
  const { offset = 0, limit = Math.min(4000, Math.floor(maxChars / 2)) } = input
  const { content, totalChars } = result
  const start = stringIndex(content, offset)
  const end = start + stringIndex(content.slice(start), limit)

  return {
    type: 'json',
    value: {
      text: content.slice(start, end),
      offset,
      totalChars,
      nextOffset: end < content.length
        ? offset + limit
        : null,
    },
  }
}

function matchText(content: string, index: number, length: number): string {
  const end = index + length
  // 一个码点最多占用两个 UTF-16 单元。
  const before = Array.from(content.slice(Math.max(0, index - contextChars * 2), index)).slice(-contextChars)
  const after = Array.from(content.slice(end, end + contextChars * 2)).slice(0, contextChars)
  return before.join('') + content.slice(index, end) + after.join('')
}

function searchOutput(input: z.infer<typeof searchInput>, result: OriginalOutput): ToolOutput {
  const { query, offset = 0, limit = 10 } = input
  const { content } = result
  const matches: { offset: number, text: string }[] = []
  const queryChars = countChars(query)
  let cursor = stringIndex(content, offset)
  let position = offset
  let nextOffset: number | null = null

  // indexOf 使用 UTF-16 下标，只累计相邻匹配之间的码点数量。
  while (cursor < content.length) {
    const index = content.indexOf(query, cursor)
    if (index < 0)
      break

    position += countChars(content, cursor, index)
    if (matches.length === limit) {
      nextOffset = position
      break
    }

    matches.push({
      offset: position,
      text: matchText(content, index, query.length),
    })
    cursor = index + query.length
    position += queryChars
  }

  return {
    type: 'json',
    value: { matches, nextOffset },
  }
}

interface QueryDefinition<Input> {
  action: '读取' | '搜索'
  description: string
  inputSchema: z.ZodType<Input>
  checkLimit: (input: Input) => string | undefined
  query: (input: Input, result: OriginalOutput, maxChars: number) => ToolOutput
}

export interface BoundOutputQuery {
  kind: 'output-query'
  hasSideEffects: false
  executionMode: 'parallel'
  declaration: { description: string, inputSchema: z.ZodType }
  decide: () => Promise<'allow'>
  checkRequest: (input: unknown) => Promise<ToolOutput | undefined>
  execute: (input: unknown) => Promise<ToolOutput>
}

export function createOutputQueries(
  reader: ToolOutputReader,
  maxChars: number,
): Record<OutputQueryName, BoundOutputQuery> {
  function bind<Input extends z.infer<typeof readInput>>(
    definition: QueryDefinition<Input>,
  ): BoundOutputQuery {
    const { description, inputSchema, action, query, checkLimit } = definition

    return {
      kind: 'output-query',
      hasSideEffects: false,
      executionMode: 'parallel',
      declaration: { description, inputSchema },
      decide: async () => 'allow',

      async checkRequest(input) {
        const parsed = inputSchema.safeParse(input)
        if (!parsed.success)
          return { type: 'error-text', value: '查询参数无效，请检查 resultId、offset 和 limit。' }

        const reason = checkLimit(parsed.data)
        if (reason)
          return { type: 'error-text', value: reason }

        if (!await reader.canRead(parsed.data.resultId))
          return unavailable()
      },

      async execute(input) {
        // 调度前已通过 checkRequest，恢复时也会重新校验。
        const request = input as Input
        const result = await reader.read(request.resultId)
        if (!result)
          return unavailable()
        if ((request.offset ?? 0) > result.totalChars)
          return outsideResult(result.totalChars)

        // 转义和返回字段也计入预算，查询结果没有新的原文引用。
        const output = query(request, result, maxChars)
        return fitsToolOutput(output, maxChars)
          ? output
          : tooLarge(action)
      },
    }
  }

  return {
    read_tool_output: bind({
      action: '读取',
      description: '读取其他工具返回的原始 resultId，不能读取查询工具的结果。offset 为从 0 开始的字符位置，limit 为字符数。可从搜索命中位置或 nextOffset 继续读取，null 表示结束。',
      inputSchema: readInput,
      checkLimit({ limit }) {
        if (limit !== undefined && limit > maxChars)
          return `读取范围过大，未执行。请保留原 resultId，将 limit 减至 ${maxChars} 以内并预留返回字段的空间。`
      },
      query: readOutput,
    }),

    search_tool_output: bind({
      action: '搜索',
      description: `在其他工具返回的原始 resultId 中区分大小写搜索字面文本，不能搜索查询工具的结果。offset 为从 0 开始的字符位置，limit 为匹配数，默认 10，最多 ${maxMatches}。返回命中位置、附近文本和下一处命中的 nextOffset。`,
      inputSchema: searchInput,
      checkLimit({ limit, query }) {
        if (limit !== undefined && limit > maxMatches)
          return `搜索范围过大，未执行。请保留原 resultId，将 limit 减至 ${maxMatches} 以内。`
        if (countChars(query) > maxChars)
          return '搜索词超过输出上限，未执行。请缩短 query 后重试。'
      },
      query: searchOutput,
    }),
  }
}
