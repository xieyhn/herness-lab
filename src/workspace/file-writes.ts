import type { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { link, lstat, open, realpath, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import PQueue from 'p-queue'
import { FileChangeError, FileUnavailableError } from './errors.ts'

const fileExistsMessage = '目标文件已存在，本次未覆盖。请先调用 read_file 读取文件。'

type FileWriteQueue = (absolute: string, write: () => Promise<void>) => Promise<void>

export function createFileWriteQueue(): FileWriteQueue {
  const queues = new Map<string, PQueue>()

  return (absolute, write) => {
    const key = process.platform === 'darwin' || process.platform === 'win32'
      ? absolute.normalize().toLowerCase()
      : absolute

    let queue = queues.get(key)
    if (!queue) {
      queue = new PQueue({ concurrency: 1 })
      queues.set(key, queue)
      queue.addEventListener('idle', () => queues.delete(key), { once: true })
    }

    // PQueue 的 signal 可能在操作真正退出前释放并发名额。取消由写入函数在发布前检查。
    return queue.add(write)
  }
}

async function assertCanonicalDirectory(directory: string): Promise<void> {
  if (await realpath(directory) !== directory)
    throw new FileUnavailableError()
}

// 审批前检查已知冲突。等待审批时目标仍可能出现，发布时由 link 保证不覆盖。
export async function assertCanCreateFile(absolute: string): Promise<void> {
  await assertCanonicalDirectory(dirname(absolute))

  try {
    await lstat(absolute)
  }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return

    throw error
  }

  throw new FileChangeError(fileExistsMessage)
}

async function removeStagedFile(path: string): Promise<void> {
  try {
    await unlink(path)
  }
  catch (cause) {
    throw new Error('文件发布后的清理未确认，需核对目标文件。', { cause })
  }
}

type FilePublication
  = { type: 'create' }
    | { type: 'replace', mode: number, checkVersion: () => Promise<void> }

export async function publishFile(
  absolute: string,
  content: Buffer,
  signal: AbortSignal,
  publication: FilePublication,
): Promise<void> {
  const parent = dirname(absolute)
  await assertCanonicalDirectory(parent)

  const temporary = join(parent, `.harness-${randomUUID()}`)
  const file = await open(temporary, 'wx', 0o600)
  let renamed = false

  try {
    {
      await using staged = file
      await staged.writeFile(content, { signal })
      await staged.chmod(publication.type === 'create'
        ? 0o600
        : publication.mode)
      await staged.sync()
    }

    await assertCanonicalDirectory(parent)

    if (publication.type === 'replace') {
      await publication.checkVersion()
      signal.throwIfAborted()
      await rename(temporary, absolute)
      renamed = true

      return
    }

    // link 只在目标仍不存在时发布完整内容。
    signal.throwIfAborted()
    await link(temporary, absolute).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'EEXIST')
        throw new FileChangeError(fileExistsMessage)

      throw error
    })
  }
  finally {
    if (!renamed)
      await removeStagedFile(temporary)
  }
}
