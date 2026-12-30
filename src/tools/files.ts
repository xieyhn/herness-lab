import type { ToolContext, ToolOutput } from '../agent/tool-catalog.ts'
import type { ProjectWorkspace } from '../workspace.ts'
import { Buffer } from 'node:buffer'
import { posix } from 'node:path'
import z from 'zod'
import { defineTool } from '../agent/tool-catalog.ts'
import { isFileUnavailable } from '../workspace.ts'

type Context = ToolContext<ProjectWorkspace>

async function preview(rows: AsyncIterable<string>, signal: AbortSignal): Promise<ToolOutput> {
  const buffer = Buffer.alloc(16 * 1024)
  let bytes = 0
  let count = 0
  let clipped = false

  try {
    for await (const row of rows) {
      const line = count
        ? `\n${row}`
        : row
      const written = buffer.write(line, bytes)
      bytes += written
      if (written > (count ? 1 : 0))
        count++

      if (written < Buffer.byteLength(line)) {
        clipped = true
        break
      }
    }
    signal.throwIfAborted()
  }
  catch (error) {
    if (signal.aborted)
      return { type: 'error-text', value: '已停止' }

    if (isFileUnavailable(error))
      return { type: 'error-text', value: '文件不可访问，请使用工作区内其他相对路径。' }

    throw error
  }

  return {
    type: 'json',
    value: {
      text: buffer.toString('utf8', 0, bytes),
      count,
      clipped,
    },
  }
}

async function* findFiles(pattern: string, { resource, signal }: Context) {
  const glob = pattern.replace(/^\.\//u, '')
  for await (const path of resource.files(signal)) {
    if (posix.matchesGlob(path, glob))
      yield path
  }
}

async function* searchText(query: string, { resource, signal }: Context) {
  for await (const path of resource.files(signal)) {
    let matches = 0
    for await (const { number, text } of resource.lines(path, signal)) {
      if (!text.includes(query))
        continue

      yield `${path}:${number}: ${text}`
      if (++matches === 50)
        break
    }
  }
}

async function* readFile(path: string, startLine: number, limit: number, { resource, signal }: Context) {
  for await (const { number, text } of resource.lines(path, signal)) {
    if (number < startLine)
      continue

    yield `${number}: ${text}`
    if (number - startLine + 1 === limit)
      break
  }
}

export const fileTools = {
  find_files: defineTool({
    executionMode: 'parallel',
    description: '按 glob 查找工作区文件，返回匹配的相对路径和数量。最多进入 8 层子目录，例如 **/*.ts。',
    inputSchema: z.strictObject({
      pattern: z.string().trim().min(1).max(96).regex(/^[\p{L}\p{N}_@ ./*?-]+$/u),
    }),
    execute: ({ pattern }, context: Context) => preview(findFiles(pattern, context), context.signal),
  }),

  search_text: defineTool({
    executionMode: 'parallel',
    description: '按字面量区分大小写搜索工作区文本，返回路径、行号和匹配行。每个文件最多 50 行，count 为 0 时可更换关键词。',
    inputSchema: z.strictObject({
      query: z.string().trim().min(1).max(100),
    }),
    execute: ({ query }, context: Context) => preview(searchText(query, context), context.signal),
  }),

  read_file: defineTool({
    executionMode: 'parallel',
    description: '使用项目相对路径读取文本。行号从 1 开始，默认读 60 行，最多 200 行。',
    inputSchema: z.strictObject({
      path: z.string().min(1).max(512),
      startLine: z.int().positive().optional(),
      limit: z.int().min(1).max(200).optional(),
    }),
    execute: ({ path, startLine = 1, limit = 60 }, context: Context) =>
      preview(readFile(path, startLine, limit, context), context.signal),
  }),
}
