import type { Buffer } from 'node:buffer'
import type { Stats } from 'node:fs'
import { constants } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { FileUnavailableError } from './errors.ts'
import { isStagedFile } from './file-writes.ts'

export function resolveFilePath(root: string, path: string): string {
  if (!path.isWellFormed() || path.includes('\0') || isAbsolute(path))
    throw new FileUnavailableError()

  const parts = path.replace(/^\.\//u, '').split('/')
  if (parts.some(part => !part || part === '.' || part === '..'))
    throw new FileUnavailableError()
  // 工具路径使用 / 分隔。Windows 还需排除盘符相对路径和备用数据流。
  if (process.platform === 'win32' && /[\\:]/u.test(path))
    throw new FileUnavailableError()

  return join(root, ...parts)
}

function isRegularFile(info: Stats): boolean {
  return info.isFile() && info.nlink === 1
}

async function isPublishedFile(absolute: string): Promise<boolean> {
  if (isStagedFile(absolute))
    return false

  try {
    return isRegularFile(await lstat(absolute))
  }
  catch (error) {
    // 目录项可能在枚举和检查之间被移动或删除。
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return false
    throw error
  }
}

export async function* walkFiles(
  root: string,
  signal: AbortSignal,
  directory = '',
  depth = 0,
): AsyncGenerator<string, void> {
  signal.throwIfAborted()
  const absolute = join(root, directory)
  if (await realpath(absolute) !== absolute)
    return

  for await (const entry of await opendir(absolute)) {
    signal.throwIfAborted()
    const path = directory
      ? `${directory}/${entry.name}`
      : entry.name

    if (entry.isDirectory() && depth < 8)
      yield* walkFiles(root, signal, path, depth + 1)
    else if (entry.isFile() && await isPublishedFile(join(root, path)))
      yield path
  }
}

export async function readRegularFile(
  absolute: string,
  signal: AbortSignal,
): Promise<{ bytes: Buffer, mode: number }> {
  signal.throwIfAborted()
  if (await realpath(absolute) !== absolute || !await isPublishedFile(absolute))
    throw new FileUnavailableError()

  await using file = await open(
    absolute,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  const info = await file.stat()
  if (!isRegularFile(info))
    throw new FileUnavailableError()

  const bytes = await file.readFile({ signal })
  return { bytes, mode: info.mode & 0o777 }
}
