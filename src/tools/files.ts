import type { ToolCallReconciliationOutcome } from '../agent/reconciliation.ts'
import type { ToolContext, ToolOutput, ToolPreparation } from '../agent/tool-catalog.ts'
import type { FilePlan, ProjectWorkspace } from '../workspace/workspace.ts'
import { Buffer } from 'node:buffer'
import { posix } from 'node:path'
import z from 'zod'
import { defineTool } from '../agent/tool-catalog.ts'
import { FileChangeError, isFileUnavailable } from '../workspace/errors.ts'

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

    return fileError(error)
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

async function* readFile(path: string, startLine: number, limit: number, context: Context) {
  const text = await context.resource.readText(path, context)
  const rows = text.split(/\r\n?|\n/u)
  if (!rows.at(-1))
    rows.pop()

  for (let index = startLine - 1; index < rows.length && index < startLine + limit - 1; index++) {
    context.signal.throwIfAborted()
    yield `${index + 1}: ${rows[index]}`
  }
}

const pathSchema = z.string().min(1).max(512)
const fileText = z.string().refine(value => value.isWellFormed() && !value.includes('\0'))
const createInput = z.strictObject({ path: pathSchema, content: fileText })
const editInput = z.strictObject({
  path: pathSchema,
  edits: z.array(z.strictObject({
    oldText: fileText.min(1),
    newText: fileText,
  })).min(1),
})

function fileError(error: unknown): ToolOutput {
  if (error instanceof FileChangeError)
    return { type: 'error-text', value: error.message }
  if (isFileUnavailable(error))
    return { type: 'error-text', value: '文件不可访问，请使用工作区内其他相对路径。' }

  throw error
}

async function prepareFile(plan: Promise<FilePlan>): Promise<ToolPreparation> {
  try {
    return {
      status: 'prepared',
      ...await plan,
    }
  }
  catch (error) {
    return {
      status: 'rejected',
      output: fileError(error),
    }
  }
}

async function writeFileResult(
  path: string,
  signal: AbortSignal,
  write: Promise<void>,
): Promise<ToolOutput> {
  try {
    await write
    return {
      type: 'json',
      value: { path, result: 'content-written' },
    }
  }
  catch (error) {
    const cancelled = signal.aborted && error === signal.reason
    if (cancelled || (error instanceof Error && error.name === 'AbortError'))
      return { type: 'error-text', value: '已停止' }

    return fileError(error)
  }
}

async function reconcileFile(
  path: string,
  signal: AbortSignal,
  matches: Promise<boolean>,
): Promise<ToolCallReconciliationOutcome> {
  try {
    if (await matches) {
      return {
        status: 'resolved',
        output: {
          type: 'json',
          value: { path, result: 'already-satisfied' },
        },
      }
    }

    return { status: 'unresolved', reason: '文件内容与计划不一致，无法确认原操作。' }
  }
  catch (error) {
    signal.throwIfAborted()
    if (error instanceof FileChangeError)
      return { status: 'unresolved', reason: error.message }
    if (error instanceof Error) {
      const { code }: NodeJS.ErrnoException = error
      if (code === 'ENOENT')
        return { status: 'unresolved', reason: '核对时目标文件不存在。' }
    }

    throw error
  }
}

export const fileTools = {
  find_files: defineTool({
    hasSideEffects: false,
    executionMode: 'parallel',
    description: '按 glob 查找工作区文件，返回匹配的相对路径和数量。最多进入 8 层子目录，例如 **/*.ts。',
    inputSchema: z.strictObject({
      pattern: z.string().trim().min(1).max(96).regex(/^[\p{L}\p{N}_@ ./*?-]+$/u),
    }),
    execute: ({ pattern }, context: Context) => preview(findFiles(pattern, context), context.signal),
  }),

  search_text: defineTool({
    hasSideEffects: false,
    executionMode: 'parallel',
    description: '按字面量区分大小写搜索工作区文本，返回路径、行号和匹配行。每个文件最多 50 行，count 为 0 时可更换关键词。',
    inputSchema: z.strictObject({
      query: z.string().trim().min(1).max(100),
    }),
    execute: ({ query }, context: Context) => preview(searchText(query, context), context.signal),
  }),

  read_file: defineTool({
    hasSideEffects: false,
    executionMode: 'parallel',
    description: '使用项目相对路径读取文本。行号从 1 开始，默认读 60 行，最多 200 行。',
    inputSchema: z.strictObject({
      path: pathSchema,
      startLine: z.int().positive().optional(),
      limit: z.int().min(1).max(200).optional(),
    }),
    execute: ({ path, startLine = 1, limit = 60 }, context: Context) =>
      preview(readFile(path, startLine, limit, context), context.signal),
  }),

  create_file: defineTool({
    hasSideEffects: true,
    executionMode: 'exclusive',
    description: '在已有目录下创建 UTF-8 文本文件，使用工作区相对路径，不允许覆盖文件。',
    inputSchema: createInput,

    prepare(input, context: Context) {
      return prepareFile(context.resource.prepareCreate(input, context))
    },

    execute(input, context: Context, recoveryData) {
      const write = context.resource.applyCreate(input, context, recoveryData)

      return writeFileResult(input.path, context.signal, write)
    },

    reconcile({ path }, { resource, signal }: Context, recoveryData) {
      return reconcileFile(path, signal, resource.matchesCreate(path, signal, recoveryData))
    },
  }),

  edit_file: defineTool({
    hasSideEffects: true,
    executionMode: 'exclusive',
    description: [
      '先用 read_file 读取，再对同一文件进行一次或多次精确替换，oldText 不含行号，必须唯一且互不重叠。',
      '多处匹配时，在 oldText 和 newText 中保留相同的上下文以定位目标。',
      '文件变化时必须重新读取再编辑。',
    ].join(''),
    inputSchema: editInput,

    prepare(input, context: Context) {
      return prepareFile(context.resource.prepareEdit(input, context))
    },

    execute(input, context: Context, recoveryData) {
      const write = context.resource.applyEdit(input, context, recoveryData)

      return writeFileResult(input.path, context.signal, write)
    },

    reconcile({ path }, { resource, signal }: Context, recoveryData) {
      return reconcileFile(path, signal, resource.matchesEdit(path, signal, recoveryData))
    },
  }),
}
