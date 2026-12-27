import type { ContextLimits } from '../llm/context-budget.ts'
import type { LlmConfig, ModelContext } from '../llm/types.ts'
import type { ModelMessage } from '../message/types.ts'
import type { SessionEvent, SessionEventOf } from '../session/events.ts'
import { measureContextBudget } from '../llm/context-budget.ts'

export function readContextHistory(
  events: readonly SessionEvent[],
  beforeSeq = Number.POSITIVE_INFINITY,
) {
  let systemPrompt = ''
  let summary: { seq: number, message: ModelMessage } | undefined

  const messages: ModelMessage[] = []
  const turnStarts = new Map<number, number>()

  for (const event of events) {
    if (event.seq >= beforeSeq)
      break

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

      case 'tool/result':
        messages.push({
          role: 'tool',
          content: [event.data.result],
        })
        break

      case 'compaction/result': {
        if (event.data.status === 'applied') {
          summary = {
            seq: event.seq,
            message: event.data.message,
          }

          messages.length = 0
          turnStarts.clear()
        }
      }
    }
  }

  return {
    systemPrompt,
    messages,
    turnStarts,
    summary,
  }
}

function buildModelContext(
  history: ReturnType<typeof readContextHistory>,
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
  events: readonly SessionEvent[],
  config: LlmConfig,
  limits: ContextLimits,
) {
  const history = readContextHistory(events)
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
