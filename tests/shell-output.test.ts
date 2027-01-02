import { Buffer } from 'node:buffer'
import { expect, it } from 'vitest'
import { createOutputCollector } from '../src/shell/output.ts'

it('没有输出时返回空文本，恰好达到上限的跨块字符完整保留', () => {
  const text = '前🚀后'
  const output = createOutputCollector(Buffer.byteLength(text))
  expect(output.result()).toEqual({ text: '', clipped: false })

  for (const byte of Buffer.from(text))
    output.append(Buffer.from([byte]))

  expect(output.result()).toEqual({ text, clipped: false })
})

it('单块输出超限后继续接收小块，尾部按原顺序展示最新内容', () => {
  const output = createOutputCollector(16)
  output.append(Buffer.from(`start${'x'.repeat(1024 * 1024)}`))
  output.append(Buffer.from('abcd'))
  output.append(Buffer.from('efg'))
  output.append(Buffer.from('hij'))

  expect(output.result()).toEqual({ text: 'start\n…\nefghij', clipped: true })
})

it('头尾截断处跳过不完整的中文和表情，分隔符也计入字节预算', () => {
  const output = createOutputCollector(15)
  output.append(Buffer.from('开始调查🚀🚀成'))

  expect(output.result()).toEqual({ text: '开\n…\n成', clipped: true })
})

it('预算很小或输入含非法字节时，输出编码后仍不超限', () => {
  const output = createOutputCollector(1)
  output.append(Buffer.from('abc'))
  expect(output.result()).toEqual({ text: 'c', clipped: true })

  const invalid = createOutputCollector(8)
  invalid.append(Buffer.alloc(8, 0xFF))
  const { text, clipped } = invalid.result()
  expect(clipped).toBe(true)
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(8)
})
