import type { JSONType } from 'zod'
import type { ContextLimits } from '../llm/context-budget.ts'
import type { LlmConfig, ModelContext } from '../llm/types.ts'
import type { ModelMessage, ToolResultBlock } from '../message/types.ts'
import type { SessionEvent, SessionEventOf } from '../session/events.ts'
import { measureContextBudget } from '../llm/context-budget.ts'

function readLatestSummary(
  events: readonly SessionEvent[],
  beforeSeq: number,
) {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]

    if (!event || event.seq >= beforeSeq)
      continue

    if (event.type !== 'compaction/result' || event.data.status !== 'applied')
      continue

    const prepared = events.find(item => item.seq === event.data.requestSeq)

    if (prepared?.type !== 'compaction/prepared')
      throw new Error(`找不到摘要 #${event.seq} 对应的压缩请求`)

    return {
      seq: event.seq,
      message: event.data.message,
      throughTurn: prepared.data.throughTurn,
    }
  }
}

interface PruneCandidate {
  messageIndex: number
  result: ToolResultBlock
}

function withToolValue(
  result: ToolResultBlock,
  value: JSONType,
): ToolResultBlock {
  return {
    ...result,
    outcome: { ok: true, value },
  }
}

export function readContextHistory(
  events: readonly SessionEvent[],
  beforeSeq = Number.POSITIVE_INFINITY,
) {
  let systemPrompt = ''
  const summary = readLatestSummary(events, beforeSeq)
  let currentTurn = 0

  const messages: ModelMessage[] = []
  const turnResults = new Map<number, PruneCandidate>()
  const pruneCandidates = new Map<number, PruneCandidate>()
  const turnStarts = new Map<number, number>()

  for (const event of events) {
    if (event.seq >= beforeSeq)
      break

    if (event.type === 'turn/start')
      currentTurn = event.data.turn

    if (summary && currentTurn <= summary.throughTurn && event.type !== 'system/message')
      continue

    switch (event.type) {
      case 'turn/start':
        turnStarts.set(event.data.turn, messages.length)
        break

      case 'system/message':
        systemPrompt = event.data.content
        break

      case 'user/message':
        messages.push({ role: 'user', content: event.data.content })
        break

      case 'assistant/message':{
        const { content } = event.data

        if (content.some(block => block.type === 'tool-call' || block.text.trim()))
          messages.push({ role: 'assistant', content })

        break
      }

      case 'tool/result': {
        const { result, preview } = event.data

        const visible: ToolResultBlock = preview
          ? withToolValue(result, preview)
          : result

        turnResults.set(event.seq, {
          messageIndex: messages.length,
          result: visible,
        })

        messages.push({
          role: 'tool',
          content: [visible],
        })

        break
      }

      case 'turn/end': {
        if (event.data.reason === 'completed') {
          for (const [seq, candidate] of turnResults)
            pruneCandidates.set(seq, candidate)
        }

        turnResults.clear()
        break
      }

      case 'compaction/prune': {
        for (const { targetSeq, value } of event.data.replacements) {
          const target = pruneCandidates.get(targetSeq)

          if (!target)
            continue

          const replacement = withToolValue(target.result, value)

          messages[target.messageIndex] = {
            role: 'tool',
            content: [replacement],
          }

          pruneCandidates.delete(targetSeq)
        }
        break
      }
    }
  }

  return {
    systemPrompt,
    messages,
    turnStarts,
    pruneCandidates,
    summary,
  }
}

export type ContextHistory = ReturnType<typeof readContextHistory>

function buildModelContext(
  history: ContextHistory,
  firstIncludedTurn: number,
  summarySeq: number | null,
): ModelContext {
  const start = history.turnStarts.get(firstIncludedTurn)

  if (start === undefined)
    throw new Error(`找不到第 ${firstIncludedTurn} 轮的起点`)

  const messages = history.messages.slice(start)

  if (summarySeq !== null) {
    if (history.summary?.seq !== summarySeq)
      throw new Error(`找不到对应的历史摘要 #${summarySeq}`)

    messages.unshift(history.summary.message)
  }

  return {
    systemPrompt: history.systemPrompt,
    messages,
  }
}

export function prepareModelContext(
  history: ContextHistory,
  config: LlmConfig,
  limits: ContextLimits,
) {
  const turns = Array.from(history.turnStarts.keys())
  const currentTurn = turns.pop()

  if (currentTurn === undefined)
    throw new Error('准备模型请求前需要先开始一轮对话')

  function measureFrom(
    firstIncludedTurn: number,
    summarySeq: number | null,
  ) {
    const modelContext = buildModelContext(
      history,
      firstIncludedTurn,
      summarySeq,
    )
    const budget = measureContextBudget(modelContext, config, limits)

    return {
      firstIncludedTurn,
      summarySeq,
      modelContext,
      budget,
    }
  }

  let selected = measureFrom(currentTurn, history.summary?.seq ?? null)

  if (selected.budget.remainingInputTokens < 0 && selected.summarySeq !== null)
    selected = measureFrom(currentTurn, null)

  if (selected.budget.remainingInputTokens < 0)
    return selected

  for (const turn of turns.reverse()) {
    const candidate = measureFrom(turn, selected.summarySeq)

    if (candidate.budget.remainingInputTokens < 0)
      break

    selected = candidate
  }

  return selected
}

export function restoreRequestContext(
  events: readonly SessionEvent[],
  request: SessionEventOf<'request/prepared'>,
) {
  const history = readContextHistory(events, request.seq)
  const { firstIncludedTurn, summarySeq } = request.data

  return buildModelContext(history, firstIncludedTurn, summarySeq)
}
