import type { LlmConfig, TokenUsage } from '../llm/types.ts'
import type { SessionEvent, StepPosition } from './events.ts'
import { hash } from 'node:crypto'

function promptRef(
  source: 'system' | 'title' | 'instruction',
  seq: number,
  text: string,
) {
  const version = hash('sha256', text).slice(0, 12)

  return `${source}#${seq}@${version}`
}

export interface RequestTrace extends Pick<LlmConfig, 'provider' | 'model'> {
  seq: number
  promptRef: string
  purpose: 'chat' | 'title' | 'compaction'
  position: StepPosition | undefined
  retry: number
  attempts: Map<number, TokenUsage | null>
}

function applyRequestEvent(
  request: RequestTrace,
  event: SessionEvent,
) {
  const { type, data } = event
  const { attempts, retry } = request

  switch (type) {
    case 'request/queued':
      return `retry=${data.retry}`

    case 'request/started':
      attempts.set(0, null)
      return ''

    case 'request/retry-started':
      request.retry = data.retry
      attempts.set(data.retry, null)
      return `#${data.retry}`

    case 'request/retry-scheduled':
    case 'request/failed': {
      const { failure } = data

      if ('usage' in failure) {
        attempts.set(retry, failure.usage)
      }
      else if (
        type === 'request/retry-scheduled'
        || ['request', 'connection', 'stream'].includes(failure.kind)
      ) {
        attempts.set(retry, null)
      }

      const reason = failure.kind === 'request' && failure.status !== undefined
        ? `HTTP ${failure.status}`
        : failure.kind

      return type === 'request/failed'
        ? reason
        : `${reason} · ${data.delayMs} ms`
    }

    case 'assistant/message':
    case 'title/result':
    case 'compaction/result': {
      attempts.set(retry, data.usage)

      const tokens = data.usage?.totalTokens ?? '?'

      const status = type === 'assistant/message'
        ? data.finishReason
        : data.status

      return `${status} · ${tokens} tokens`
    }

    case 'request/prepared':
    case 'title/prepared':
    case 'compaction/prepared':
      return `${request.model} · ${request.promptRef}`

    default:
      return ''
  }
}

interface TraceOptions {
  turn: number | undefined
  inheritedEventCount: number
}

export function buildTrace(
  events: readonly SessionEvent[],
  { turn, inheritedEventCount }: TraceOptions,
) {
  const requests = new Map<number, RequestTrace>()
  const messages = new Map<number, StepPosition>()
  const rows = []

  let systemPromptRef = 'system 未记录'
  let step: StepPosition | undefined
  let chat: RequestTrace | undefined
  let startTime: number | undefined

  for (const event of events) {
    const { seq, time, type, data } = event

    if (type === 'system/message') {
      systemPromptRef = promptRef('system', seq, data.content)
      continue
    }

    if (seq < inheritedEventCount)
      continue

    let position: Partial<StepPosition> = step ?? {}
    let request: RequestTrace | undefined
    let detail = ''

    switch (type) {
      case 'turn/start':
      case 'turn/end':
        position = data

        if (type === 'turn/end')
          detail = data.reason

        break

      case 'step/start':
        step = data
        position = data
        break

      case 'step/end':
        position = data
        step = undefined
        chat = undefined
        break

      case 'user/message':
        if (step)
          messages.set(seq, step)

        continue

      case 'tool/call':
        detail = `${data.call.name} · ${data.call.id}`
        break

      case 'tool/result':
        detail = `${data.result.toolCallId} · ${data.result.outcome.ok ? 'ok' : 'error'}`
        break

      case 'request/prepared':
      case 'title/prepared':
      case 'compaction/prepared': {
        const { provider, model } = data.config

        request = {
          seq,
          provider,
          model,
          promptRef: systemPromptRef,
          position: step,
          purpose: 'chat',
          retry: 0,
          attempts: new Map(),
        }

        if (type === 'request/prepared') {
          chat = request
        }
        else if (type === 'title/prepared') {
          request.purpose = 'title'
          request.promptRef = promptRef(
            'title',
            seq,
            data.context.systemPrompt,
          )

          request.position = messages.get(data.messageSeq)
        }
        else {
          const text = data.instruction.content
            .map(block => block.text)
            .join('\n')

          request.purpose = 'compaction'

          request.promptRef = `${systemPromptRef} + ${promptRef('instruction', seq, text)}`

          if (data.trigger.kind === 'manual')
            request.position = undefined
        }

        requests.set(seq, request)
        break
      }

      case 'assistant/message':
        request = chat
        break

      default:
        if (type === 'session/title' || !('requestSeq' in data))
          continue

        request = requests.get(data.requestSeq)
    }

    if (request) {
      position = request.position ?? {}
      detail = applyRequestEvent(request, event)
    }

    if (turn !== undefined && position.turn !== turn)
      continue

    startTime ??= time

    rows.push({
      seq,
      ms: time - startTime,
      turn: position.turn,
      step: position.step,
      event: type,
      request: request?.seq,
      detail,
    })
  }

  const selected = Array.from(requests.values()).filter(
    request => turn === undefined || request.position?.turn === turn,
  )

  return {
    rows,
    requests: selected,
  }
}
