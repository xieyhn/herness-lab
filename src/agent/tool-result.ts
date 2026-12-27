import type { JSONType } from 'zod'
import type { ToolResultBlock } from '../message/types.ts'
import type { SessionEventMap } from '../session/events.ts'
import type { Session } from '../session/session.ts'
import type { ToolResultPage } from '../tools/types.ts'
import type { ContextHistory } from './model-context.ts'
import { estimateListTokens } from '../llm/context-budget.ts'

function resultChars(value: JSONType) {
  const text = typeof value === 'string'
    ? value
    : JSON.stringify(value)

  return Array.from(text)
}

function makePage(
  chars: string[],
  resultSeq: number,
  offset: number,
  pageSize: number,
): ToolResultPage {
  const end = Math.min(offset + pageSize, chars.length)

  return {
    resultSeq,
    offset,
    nextOffset: end < chars.length
      ? end
      : null,
    totalChars: chars.length,
    text: chars.slice(offset, end).join(''),
  }
}

export function prepareToolResult(
  result: ToolResultBlock,
  resultSeq: number,
  pageSize?: number,
) {
  if (pageSize === undefined || !result.outcome.ok)
    return { result }

  const { value } = result.outcome
  const chars = resultChars(value)

  if (chars.length <= pageSize)
    return { result }

  const preview = makePage(chars, resultSeq, 0, pageSize)

  if (estimateListTokens([preview]) >= estimateListTokens([value]))
    return { result }

  return { result, preview }
}

export async function readResultPage(
  session: Session,
  resultSeq: number,
  offset: number,
) {
  const events = await session.readEvents()
  const event = events.find(item => item.seq === resultSeq)

  if (event?.type !== 'tool/result' || !event.data.result.outcome.ok)
    throw new Error('找不到对应的工具结果')

  const { preview } = event.data

  if (!preview || preview.nextOffset === null || offset >= preview.totalChars)
    throw new Error('该结果不可分页或偏移量超出范围')

  const chars = resultChars(event.data.result.outcome.value)

  const pageSize = preview.nextOffset - preview.offset

  return makePage(chars, resultSeq, offset, pageSize)
}

function shortenValue(value: JSONType, keepChars: number) {
  const fields = typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value
    : undefined

  const body = fields?.text

  const source = typeof body === 'string'
    ? body
    : value

  const chars = resultChars(source)

  if (chars.length <= keepChars)
    return

  const head = chars.slice(0, Math.ceil(keepChars / 2)).join('')
  const tail = chars.slice(-Math.floor(keepChars / 2)).join('')
  const text = `${head}...[中间已省略]...${tail}`

  if (typeof body === 'string')
    return { ...fields, text }

  return typeof value === 'string'
    ? text
    : { excerpt: text }
}

export function planToolPruning(
  candidates: ContextHistory['pruneCandidates'],
  keepChars: number,
) {
  const replacements: SessionEventMap['compaction/prune']['replacements'] = []

  for (const [targetSeq, { result }] of candidates) {
    if (!result.outcome.ok)
      continue

    const original = result.outcome.value
    const value = shortenValue(original, keepChars)

    if (value !== undefined && estimateListTokens([value]) < estimateListTokens([original]))
      replacements.push({ targetSeq, value })
  }

  return replacements
}
