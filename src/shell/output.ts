import { Buffer } from 'node:buffer'

export interface ShellOutput {
  text: string
  clipped: boolean
}

interface OutputCollector {
  append: (chunk: Buffer) => void
  result: () => ShellOutput
}

function clipOutput(head: Buffer, tail: Buffer, maxBytes: number): string {
  // 两端各留得下一个完整的 UTF-8 字符时才插入分隔符。
  const separator = '\n…\n'
  const marker = maxBytes >= Buffer.byteLength(separator) + 8
    ? separator
    : ''
  const budget = maxBytes - Buffer.byteLength(marker)
  const headBytes = Math.floor(budget / 2)
  const tailBytes = budget - headBytes

  // 流式解码让头部未结束的字符留在解码器中。尾部跳过截断处的续字节。
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
  const prefix = decoder.decode(head.subarray(0, headBytes), { stream: true })
  let start = tail.length - tailBytes
  while (start < tail.length && (tail.readUInt8(start) & 0xC0) === 0x80)
    start++

  return prefix + marker + tail.toString('utf8', start)
}

export function createOutputCollector(maxBytes: number): OutputCollector {
  const storage = Buffer.alloc(maxBytes)
  const head = storage.subarray(0, Math.floor(maxBytes / 2))
  const tail = storage.subarray(head.length)
  let received = 0
  let cursor = 0

  function append(chunk: Buffer): void {
    const copied = chunk.copy(head, Math.min(received, head.length))
    received += chunk.length

    // 头部写满后只在尾部循环覆盖，不持有原始输出块。
    const rest = chunk.subarray(copied)
    if (rest.length >= tail.length) {
      rest.copy(tail, 0, rest.length - tail.length)
      cursor = 0
      return
    }

    const written = rest.copy(tail, cursor)
    if (written < rest.length)
      rest.copy(tail, 0, written)
    cursor = (cursor + rest.length) % tail.length
  }

  function result(): ShellOutput {
    const clipped = received > maxBytes
    let text: string
    if (clipped) {
      const orderedTail = Buffer.concat([
        tail.subarray(cursor),
        tail.subarray(0, cursor),
      ])
      text = clipOutput(head, orderedTail, maxBytes)
    }
    else {
      text = storage.toString('utf8', 0, received)
    }

    // 非 UTF-8 输出中的非法字节可能解码成更长的替换字符。
    if (Buffer.byteLength(text) > maxBytes) {
      const encoded = Buffer.from(text)
      return {
        text: clipOutput(encoded, encoded, maxBytes),
        clipped: true,
      }
    }

    return { text, clipped }
  }

  return { append, result }
}
