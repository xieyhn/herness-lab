import type { ToolOutput } from './tool-catalog.ts'
import { randomUUID } from 'node:crypto'

export const outputQueryNames = ['read_tool_output', 'search_tool_output'] as const
export type OutputQueryName = typeof outputQueryNames[number]

const reservedNames = new Set<string>(outputQueryNames)

export function isOutputQuery(name: string): name is OutputQueryName {
  return reservedNames.has(name)
}

export interface FullToolOutput {
  id: string
  format: 'text' | 'json'
  content: string
  totalChars: number
}

export type OriginalOutput = Pick<FullToolOutput, 'content' | 'totalChars'>

export interface ToolOutputReader {
  canRead: (resultId: string) => Promise<boolean>
  read: (resultId: string) => Promise<OriginalOutput | undefined>
}

interface ProcessedToolOutput {
  output: ToolOutput
  fullOutput?: FullToolOutput
}

// 存储、预览、分页和搜索统一以 Unicode 码点计数。字符串下标仅在进程内使用。
export function countChars(text: string, start = 0, end = text.length): number {
  let count = 0
  for (let index = start; index < end; count++) {
    index += (text.codePointAt(index) ?? 0) > 0xFFFF
      ? 2
      : 1
  }
  return count
}

export function fitsToolOutput(output: ToolOutput, maxChars: number): boolean {
  const encoded = JSON.stringify(output)
  return encoded.length <= maxChars || (encoded.length <= maxChars * 2 && countChars(encoded) <= maxChars)
}

export function processToolOutput(result: ToolOutput, maxChars: number): ProcessedToolOutput {
  if (fitsToolOutput(result, maxChars)) {
    return {
      output: structuredClone(result),
    }
  }

  const isText = result.type === 'text' || result.type === 'error-text'
  const isError = result.type === 'error-text' || result.type === 'error-json' || result.type === 'execution-denied'
  const value = result.type === 'execution-denied'
    ? result
    : result.value
  const content = isText
    ? result.value.toWellFormed()
    : JSON.stringify(value)
  const fullOutput: FullToolOutput = {
    id: randomUUID(),
    format: isText ? 'text' : 'json',
    content,
    totalChars: countChars(content),
  }

  const { id, format, totalChars } = fullOutput
  const visible = {
    type: isError ? 'error-json' : 'json',
    value: {
      truncated: true,
      resultId: id,
      format,
      totalChars,
      preview: '',
    },
  } satisfies ToolOutput

  // 只拆出两端，避免为整份日志创建字符数组。转义后的预览和引用一起计入预算。
  const head = Array.from(content.slice(0, maxChars))
  const tail = Array.from(content.slice(-maxChars))
  let lower = 0
  let upper = Math.min(totalChars, maxChars)
  while (lower <= upper) {
    const size = Math.floor((lower + upper) / 2)
    const prefix = head.slice(0, Math.ceil(size / 2)).join('')
    const suffix = tail.slice(tail.length - Math.floor(size / 2)).join('')
    const preview = `${prefix}\n…\n${suffix}`
    if (fitsToolOutput({
      ...visible,
      value: { ...visible.value, preview },
    }, maxChars)) {
      visible.value.preview = preview
      lower = size + 1
    }
    else {
      upper = size - 1
    }
  }

  return { output: visible, fullOutput }
}
