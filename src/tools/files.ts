import type { ToolCallReconciliationOutcome } from '../agent/reconciliation.ts'
import type { ToolContext, ToolOutput, ToolPreparation } from '../agent/tool-catalog.ts'
import type { FilePlan } from '../workspace/workspace.ts'
import { Minimatch } from 'minimatch'
import z from 'zod'
import { defineTool } from '../agent/tool-catalog.ts'
import { FileChangeError, isFileUnavailable } from '../workspace/errors.ts'

async function collectRows(rows: AsyncIterable<string>, signal: AbortSignal): Promise<ToolOutput> {
  const lines: string[] = []

  try {
    for await (const row of rows)
      lines.push(row)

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
      count: lines.length,
      text: lines.join('\n'),
    },
  }
}

async function* findFiles(pattern: string, { workspace, signal }: ToolContext) {
  const glob = new Minimatch(pattern.replace(/^\.\//u, ''), {
    dot: true,
    nocomment: true,
    nonegate: true,
    nobrace: true,
    noext: true,
  })

  for await (const path of workspace.files(signal)) {
    if (glob.match(path))
      yield path
  }
}

function splitLines(text: string): string[] {
  const rows = text.split(/\r\n?|\n/u)
  if (!rows.at(-1))
    rows.pop()
  return rows
}

async function* searchText(query: string, { workspace, signal }: ToolContext) {
  for await (const { path, text } of workspace.textFiles(signal)) {
    let matches = 0
    for (const [index, line] of splitLines(text).entries()) {
      signal.throwIfAborted()
      if (!line.includes(query))
        continue

      yield `${path}:${index + 1}: ${line}`
      if (++matches === 50)
        break
    }
  }
}

async function* readFile(path: string, startLine: number, limit: number, context: ToolContext) {
  const text = await context.workspace.readText(path, context)
  const rows = splitLines(text)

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
    description: '按 glob 查找工作区文件，包括隐藏文件和二进制文件。支持 *、? 和 **，例如 **/*.ts。最多进入 8 层子目录，返回相对路径和数量。',
    inputSchema: z.strictObject({
      pattern: z.string().trim().min(1).max(96),
    }),
    execute: ({ pattern }, context) => collectRows(findFiles(pattern, context), context.signal),
  }),

  search_text: defineTool({
    hasSideEffects: false,
    executionMode: 'parallel',
    description: '按字面量区分大小写搜索工作区文本，跳过二进制和不支持的编码，返回路径、行号和匹配行。每个文件最多 50 行，count 为 0 时可更换关键词。',
    inputSchema: z.strictObject({
      query: z.string().trim().min(1).max(100),
    }),
    execute: ({ query }, context) => collectRows(searchText(query, context), context.signal),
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
    execute: ({ path, startLine = 1, limit = 60 }, context) =>
      collectRows(readFile(path, startLine, limit, context), context.signal),
  }),

  create_file: defineTool({
    hasSideEffects: true,
    executionMode: 'exclusive',
    description: '在已有目录下创建 UTF-8 文本文件，使用工作区相对路径，不允许覆盖文件。',
    inputSchema: createInput,

    prepare(input, context) {
      return prepareFile(context.workspace.prepareCreate(input, context))
    },

    execute(input, context, recoveryData) {
      const write = context.workspace.applyCreate(input, context, recoveryData)

      return writeFileResult(input.path, context.signal, write)
    },

    reconcile({ path }, { workspace, signal }, recoveryData) {
      return reconcileFile(path, signal, workspace.matchesCreate(path, signal, recoveryData))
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

    prepare(input, context) {
      return prepareFile(context.workspace.prepareEdit(input, context))
    },

    execute(input, context, recoveryData) {
      const write = context.workspace.applyEdit(input, context, recoveryData)

      return writeFileResult(input.path, context.signal, write)
    },

    reconcile({ path }, { workspace, signal }, recoveryData) {
      return reconcileFile(path, signal, workspace.matchesEdit(path, signal, recoveryData))
    },
  }),
}
