export class FileChangeError extends Error {}

export class FileUnavailableError extends Error {}

const unavailableCodes = new Set([
  'ENOENT',
  'ENOTDIR',
  'EACCES',
  'EPERM',
  'ELOOP',
  'EISDIR',
  'ENAMETOOLONG',
  'EROFS',
])

export function isFileUnavailable(error: unknown): boolean {
  if (error instanceof FileUnavailableError)
    return true
  if (!(error instanceof Error))
    return false

  const { code }: NodeJS.ErrnoException = error

  return typeof code === 'string' && unavailableCodes.has(code)
}
