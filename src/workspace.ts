import { constants } from 'node:fs'
import { lstat, open, opendir, realpath, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'

class FileUnavailable extends Error {}

const unavailableCodes = new Set([
  'ENOENT',
  'ENOTDIR',
  'EACCES',
  'EPERM',
  'ELOOP',
])

export function isFileUnavailable(error: unknown) {
  return error instanceof FileUnavailable
    || (error instanceof Error && 'code' in error && unavailableCodes.has(String(error.code)))
}

function allowedName(name: string) {
  return /^[\p{L}\p{N}_@ -][\p{L}\p{N}_@ .-]*$/u.test(name)
    && name.toLowerCase() !== 'node_modules'
}

function allowedFile(name: string) {
  return name === 'package.json' || /\.(?:[cm]?[jt]sx?|md|txt)$/iu.test(name)
}

export async function openWorkspace(root: string) {
  const base = await realpath(root)

  if (!(await stat(base)).isDirectory())
    throw new Error('项目目录不可用')

  async function* walk(directory: string, depth: number, signal: AbortSignal): AsyncGenerator<string, void> {
    signal.throwIfAborted()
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

  async function* lines(path: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const parts = path.replace(/^\.\//u, '').split('/')
    if (!parts.every(allowedName) || !allowedFile(basename(path)))
      throw new FileUnavailable()

    const absolute = join(base, ...parts)
    if (await realpath(absolute) !== absolute)
      throw new FileUnavailable()

    await using file = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = await file.stat()
    if (!info.isFile() || info.nlink !== 1)
      throw new FileUnavailable()

    let number = 0
    for await (const text of file.readLines({ autoClose: false, signal })) {
      signal.throwIfAborted()
      yield { number: ++number, text }
    }
  }

  return {
    files: (signal: AbortSignal) => walk('', 0, signal),
    lines,
  }
}

export type ProjectWorkspace = Awaited<ReturnType<typeof openWorkspace>>
