import { Buffer } from 'node:buffer'
import { FileChangeError } from './errors.ts'

export interface TextEdit {
  oldText: string
  newText: string
}

interface FileText {
  text: string
  encode: (text: string) => Buffer
}

const utf8Bom = Buffer.from([0xEF, 0xBB, 0xBF])
const utf16LE = Buffer.from([0xFF, 0xFE])
const utf16BE = Buffer.from([0xFE, 0xFF])

// 仅处理可无损往返的 UTF-8 或带 BOM 的 UTF-16。版本始终用原始字节计算。
export function tryDecodeFile(bytes: Buffer): FileText | undefined {
  const bom = [utf8Bom, utf16LE, utf16BE]
    .find(prefix => bytes.subarray(0, prefix.length).equals(prefix))
  const body = bytes.subarray(bom?.length ?? 0)
  const encoding = bom === utf16LE || bom === utf16BE
    ? 'utf16le'
    : 'utf8'
  if (encoding === 'utf16le' && body.length % 2)
    return
  if (encoding === 'utf8' && body.includes(0))
    return

  const text = (bom === utf16BE
    ? Buffer.from(body).swap16()
    : body).toString(encoding)

  function encode(value: string): Buffer {
    const output = Buffer.from(value, encoding)
    if (bom === utf16BE)
      output.swap16()

    return bom
      ? Buffer.concat([bom, output])
      : output
  }

  if (!text.isWellFormed() || text.includes('\0') || !encode(text).equals(bytes))
    return

  return { text, encode }
}

export function decodeFile(bytes: Buffer): FileText {
  const file = tryDecodeFile(bytes)
  if (!file)
    throw new FileChangeError('仅支持 UTF-8 和带字节顺序标记的 UTF-16 文本文件。')

  return file
}

function normalizeLines(text: string): string {
  return text.replace(/\r\n?/gu, '\n')
}

export function previewLines(prefix: string, text: string): string {
  return normalizeLines(text)
    .split('\n')
    .map(line => prefix + line)
    .join('\n')
}

export function applyTextEdits(
  file: FileText,
  edits: TextEdit[],
): { content: Buffer, preview: string } {
  const source = normalizeLines(file.text)
  const ranges = edits.map((edit) => {
    const oldText = normalizeLines(edit.oldText)
    const start = source.indexOf(oldText)
    if (!oldText || start < 0 || source.includes(oldText, start + 1))
      throw new FileChangeError('原文本必须在文件中恰好出现一次。请重新读取文件并提供唯一的上下文。')

    return {
      start,
      end: start + oldText.length,
      oldText,
      newText: normalizeLines(edit.newText),
    }
  }).sort((a, b) => a.start - b.start)

  // 匹配使用统一换行，未修改部分逐行保留原换行符，新行沿用附近的格式。
  const endings = file.text.match(/\r\n?|\n/gu) ?? []
  let line = 0
  let offset = 0
  let result = ''
  const preview: string[] = []

  function copyUntil(end: number): string {
    return source.slice(offset, end).replaceAll('\n', () => endings[line++] ?? '\n')
  }

  for (const range of ranges) {
    if (range.start < offset)
      throw new FileChangeError('多个编辑范围重叠，请合并后重新提交。')

    result += copyUntil(range.start)
    preview.push(
      `@@ 第 ${line + 1} 行 @@`,
      previewLines('-', range.oldText),
      previewLines('+', range.newText),
    )

    const nextLine = line + range.oldText.split('\n').length - 1
    const defaultEnding = endings[line] ?? endings[line - 1] ?? '\n'
    result += range.newText.replaceAll('\n', () => (line < nextLine
      ? endings[line++] ?? defaultEnding
      : defaultEnding))
    line = nextLine
    offset = range.end
  }

  result += copyUntil(source.length)
  if (file.text === result)
    throw new FileChangeError('编辑与原文相同，文件没有变化。')

  return {
    content: file.encode(result),
    preview: preview.join('\n'),
  }
}
