import type { FileHandle } from 'node:fs/promises'
import type { ShellCommand, ShellOptions } from '../shell/config.ts'
import type { TextEdit } from './text-edits.ts'
import { Buffer } from 'node:buffer'
import { hash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, opendir, realpath, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import z from 'zod'
import { resolveShellConfig } from '../shell/config.ts'
import { FileChangeError, FileUnavailableError, isFileUnavailable } from './errors.ts'
import { assertCanCreateFile, createFileWriteQueue, publishFile } from './file-writes.ts'
import { applyTextEdits, decodeFile, previewLines } from './text-edits.ts'

function allowedName(name: string): boolean {
  return /^[\p{L}\p{N}_@ -][\p{L}\p{N}_@ .-]*$/u.test(name)
    && name.toLowerCase() !== 'node_modules'
}

function allowedFile(name: string): boolean {
  return name === 'package.json' || /\.(?:[cm]?[jt]sx?|md|txt)$/iu.test(name)
}

interface WorkspaceContext {
  signal: AbortSignal
  getSessionToolState: <T>(create: () => T) => T
  getHarnessToolState: <T>(create: () => T) => T
}

interface CreateRequest {
  path: string
  content: string
}

interface EditRequest {
  path: string
  edits: TextEdit[]
}

const createPlan = z.strictObject({
  targetId: z.string(),
  targetVersion: z.string(),
})
const editPlan = createPlan.extend({
  sourceVersion: z.string(),
})

type CreatePlan = z.infer<typeof createPlan>
type EditPlan = z.infer<typeof editPlan>

export interface FilePlan<Plan = CreatePlan | EditPlan> {
  recoveryData: Plan
  preview: string
}

const versionConflictMessage = '文件在读取后已发生变化，本次未写入。请重新调用 read_file，再根据最新内容生成编辑方案。'

function createFileReadVersions(): Map<string, string> {
  return new Map()
}

interface WorkspaceOptions {
  shell?: ShellOptions
}

interface ShellPlan {
  execution: ShellCommand
  recoveryData: string
}

export async function openWorkspace(root: string, options: WorkspaceOptions = {}) {
  const base = await realpath(root)
  const identity = await stat(base, { bigint: true })
  if (!identity.isDirectory())
    throw new Error('项目目录不可用')

  const shell = options.shell && resolveShellConfig(options.shell)

  async function checkRoot(): Promise<void> {
    const current = await lstat(base, { bigint: true })
    if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino)
      throw new FileUnavailableError()
  }

  async function prepareShell(command: string): Promise<ShellPlan | null> {
    if (!shell)
      return null

    try {
      await checkRoot()
      if (await realpath(base) !== base)
        return null
    }
    catch (error) {
      if (isFileUnavailable(error))
        return null
      throw error
    }

    // 审批绑定工作区身份、原命令和宿主配置。恢复记录只保存摘要，不保存环境变量。
    const execution = { ...shell, cwd: base, command }
    const recoveryData = hash('sha256', [
      identity.dev,
      identity.ino,
      JSON.stringify(execution),
    ].join('\0'))
    return { execution, recoveryData }
  }

  function target(path: string) {
    const parts = path.replace(/^\.\//u, '').split('/')
    if (!parts.every(allowedName) || !allowedFile(basename(path)))
      throw new FileUnavailableError()

    const absolute = join(base, ...parts)
    const targetId = hash('sha256', [identity.dev, identity.ino, absolute].join('\0'))

    return { absolute, targetId }
  }

  async function* walk(directory: string, depth: number, signal: AbortSignal): AsyncGenerator<string, void> {
    signal.throwIfAborted()
    if (depth === 0)
      await checkRoot()

    const absolute = join(base, directory)
    if (await realpath(absolute) !== absolute)
      return

    for await (const entry of await opendir(absolute)) {
      signal.throwIfAborted()
      if (!allowedName(entry.name))
        continue

      const path = directory
        ? `${directory}/${entry.name}`
        : entry.name

      if (entry.isDirectory() && depth < 8) {
        yield* walk(path, depth + 1, signal)
      }
      else if (entry.isFile() && allowedFile(entry.name)) {
        const info = await lstat(join(base, path))
        if (info.isFile() && info.nlink === 1)
          yield path
      }
    }
  }

  async function openSource(path: string, signal: AbortSignal): Promise<FileHandle> {
    signal.throwIfAborted()
    const { absolute } = target(path)
    await checkRoot()
    if (await realpath(absolute) !== absolute)
      throw new FileUnavailableError()

    const file = await open(
      absolute,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )

    try {
      const info = await file.stat()
      if (!info.isFile() || info.nlink !== 1)
        throw new FileUnavailableError()

      return file
    }
    catch (error) {
      await file.close()
      throw error
    }
  }

  async function* lines(
    path: string,
    signal: AbortSignal,
  ): AsyncGenerator<{ number: number, text: string }> {
    await using file = await openSource(path, signal)
    let number = 0
    for await (const text of file.readLines({ autoClose: false, signal })) {
      signal.throwIfAborted()
      yield { number: ++number, text }
    }
  }

  async function inspectFile(
    path: string,
    signal: AbortSignal,
  ): Promise<{ bytes: Buffer, version: string, mode: number }> {
    await using file = await openSource(path, signal)
    const bytes = await file.readFile({ signal })
    const version = hash('sha256', bytes)
    const mode = (await file.stat()).mode & 0o777

    return { bytes, version, mode }
  }

  async function readText(path: string, context: WorkspaceContext): Promise<string> {
    const { targetId } = target(path)
    const readVersions = context.getSessionToolState(createFileReadVersions)
    readVersions.delete(targetId)
    const { bytes, version } = await inspectFile(path, context.signal)
    const { text } = decodeFile(bytes)
    context.signal.throwIfAborted()
    readVersions.set(targetId, version)

    return text
  }

  async function prepareCreate(
    input: CreateRequest,
    context: WorkspaceContext,
  ): Promise<FilePlan<CreatePlan>> {
    context.signal.throwIfAborted()
    const { absolute, targetId } = target(input.path)
    await checkRoot()
    await assertCanCreateFile(absolute)

    return {
      recoveryData: {
        targetId,
        targetVersion: hash('sha256', input.content),
      },

      preview: previewLines('+', input.content),
    }
  }

  async function prepareEdit(
    input: EditRequest,
    context: WorkspaceContext,
  ): Promise<FilePlan<EditPlan>> {
    const { path, edits } = input
    const { targetId } = target(path)
    const readVersions = context.getSessionToolState(createFileReadVersions)
    const sourceVersion = readVersions.get(targetId)
    if (!sourceVersion)
      throw new FileChangeError('请先调用 read_file 读取需要编辑的文件。')

    const source = await inspectFile(path, context.signal)
    if (source.version !== sourceVersion) {
      readVersions.delete(targetId)
      throw new FileChangeError(versionConflictMessage)
    }

    const { content, preview } = applyTextEdits(decodeFile(source.bytes), edits)

    return {
      recoveryData: {
        targetId,
        sourceVersion,
        targetVersion: hash('sha256', content),
      },

      preview,
    }
  }

  function verifyTarget<Plan extends { targetId: string }>(
    path: string,
    parsed: z.ZodSafeParseResult<Plan>,
  ): { absolute: string, plan: Plan } {
    const { absolute, targetId } = target(path)
    if (!parsed.success || parsed.data.targetId !== targetId)
      throw new FileChangeError('工作区或文件变更计划已失效，请重新确认目标。')

    return { absolute, plan: parsed.data }
  }

  async function queueWrite(
    absolute: string,
    targetId: string,
    context: WorkspaceContext,
    write: () => Promise<void>,
  ): Promise<void> {
    const writeQueue = context.getHarnessToolState(createFileWriteQueue)
    await writeQueue(absolute, async () => {
      context.signal.throwIfAborted()
      context.getSessionToolState(createFileReadVersions).delete(targetId)
      await write()
    })
  }

  async function applyCreate(
    input: CreateRequest,
    context: WorkspaceContext,
    recoveryData: unknown,
  ): Promise<void> {
    const { absolute, plan } = verifyTarget(input.path, createPlan.safeParse(recoveryData))
    await queueWrite(absolute, plan.targetId, context, async () => {
      await checkRoot()
      if (hash('sha256', input.content) !== plan.targetVersion)
        throw new FileChangeError('文件内容与已确认的计划不符。')

      await publishFile(absolute, Buffer.from(input.content), context.signal, { type: 'create' })
    })
  }

  async function applyEdit(
    input: EditRequest,
    context: WorkspaceContext,
    recoveryData: unknown,
  ): Promise<void> {
    const { path, edits } = input
    const { signal } = context
    const { absolute, plan } = verifyTarget(path, editPlan.safeParse(recoveryData))
    await queueWrite(absolute, plan.targetId, context, async () => {
      const source = await inspectFile(path, signal)
      if (plan.sourceVersion !== source.version)
        throw new FileChangeError(versionConflictMessage)

      const { content } = applyTextEdits(decodeFile(source.bytes), edits)
      if (hash('sha256', content) !== plan.targetVersion)
        throw new FileChangeError('编辑内容与已确认的计划不符。')

      await publishFile(absolute, content, signal, {
        type: 'replace',
        mode: source.mode,

        async checkVersion() {
          if ((await inspectFile(path, signal)).version !== plan.sourceVersion)
            throw new FileChangeError(versionConflictMessage)
        },
      })
    })
  }

  async function matchesTarget(
    path: string,
    signal: AbortSignal,
    parsed: z.ZodSafeParseResult<CreatePlan | EditPlan>,
  ): Promise<boolean> {
    const { plan } = verifyTarget(path, parsed)
    const current = await inspectFile(path, signal)

    return current.version === plan.targetVersion
  }

  function matchesCreate(
    path: string,
    signal: AbortSignal,
    recoveryData: unknown,
  ): Promise<boolean> {
    return matchesTarget(path, signal, createPlan.safeParse(recoveryData))
  }

  function matchesEdit(
    path: string,
    signal: AbortSignal,
    recoveryData: unknown,
  ): Promise<boolean> {
    return matchesTarget(path, signal, editPlan.safeParse(recoveryData))
  }

  return {
    prepareShell,
    files: (signal: AbortSignal) => walk('', 0, signal),
    lines,
    readText,
    prepareCreate,
    prepareEdit,
    applyCreate,
    applyEdit,
    matchesCreate,
    matchesEdit,
  }
}

export type ProjectWorkspace = Awaited<ReturnType<typeof openWorkspace>>
