import type { RequestFailure } from '../llm/error.ts'
import type { ModelContext } from '../llm/types.ts'
import type { SessionEventOf } from '../session/events.ts'
import type { TurnContext } from './types.ts'
import { setTimeout as sleep } from 'node:timers/promises'
import { LlmError } from '../llm/error.ts'
import { getRetryDelayMs } from '../llm/request-policy.ts'

type RequestContext = Pick<TurnContext, 'agent' | 'signal'>

type PreparedRequest = SessionEventOf<'request/prepared' | 'compaction/prepared' | 'title/prepared'>

function describeFailure(error: unknown): RequestFailure {
  if (error instanceof LlmError)
    return error.failure

  if (error instanceof DOMException && error.name === 'TimeoutError')
    return { kind: 'timeout' }

  return { kind: 'unknown' }
}

async function waitForRetry(
  delayMs: number,
  signal: AbortSignal,
) {
  try {
    await sleep(delayMs, undefined, { signal })
  }
  catch (error) {
    signal.throwIfAborted()
    throw error
  }
}

async function generateWithRetry(
  { agent, signal }: RequestContext,
  prepared: PreparedRequest,
  modelContext: ModelContext,
  onTextDelta?: (text: string) => void,
) {
  const { session } = agent
  const { llm } = agent.ctx
  const { config } = prepared.data

  const policy = llm.getRequestPolicy(config.provider)

  const requestSignal = AbortSignal.any([
    signal,
    AbortSignal.timeout(policy.totalTimeoutMs),
  ])

  const requestSeq = prepared.seq

  let retry = 0
  let receivedText = false

  function publishText(text: string) {
    if (!text)
      return

    receivedText = true
    onTextDelta?.(text)
  }

  function recordQueue() {
    session.append({
      type: 'request/queued',
      data: { requestSeq, retry },
    })
  }

  function recordStart() {
    if (retry === 0) {
      session.append({
        type: 'request/started',
        data: { requestSeq },
      })
    }
    else {
      session.append({
        type: 'request/retry-started',
        data: { requestSeq, retry },
      })
    }
  }

  const request = {
    ...config,
    ...modelContext,
    signal: requestSignal,
  }

  while (true) {
    requestSignal.throwIfAborted()

    try {
      return await llm.generate(request, {
        onQueued: recordQueue,
        onStart: recordStart,
        onTextDelta: publishText,
      })
    }
    catch (error) {
      requestSignal.throwIfAborted()

      if (prepared.type !== 'request/prepared' || receivedText)
        throw error

      const failure = describeFailure(error)
      const delayMs = getRetryDelayMs(policy, retry, failure)

      if (delayMs === undefined)
        throw error

      retry += 1

      session.append({
        type: 'request/retry-scheduled',
        data: { requestSeq, retry, delayMs, failure },
      })

      await waitForRetry(delayMs, requestSignal)
    }
  }
}

export async function sendPreparedRequest(
  context: RequestContext,
  prepared: PreparedRequest,
  modelContext: ModelContext,
  onTextDelta?: (text: string) => void,
) {
  const { agent, signal } = context
  const { budget } = prepared.data

  try {
    signal.throwIfAborted()

    if (budget.remainingInputTokens < 0) {
      throw new LlmError(
        `预计超出输入预算 ${-budget.remainingInputTokens} 个 Token，未发送请求`,
        { kind: 'context-budget-exceeded' },
      )
    }

    return await generateWithRetry(
      context,
      prepared,
      modelContext,
      onTextDelta,
    )
  }
  catch (error) {
    signal.throwIfAborted()

    const failure = describeFailure(error)

    agent.session.append({
      type: 'request/failed',
      data: {
        requestSeq: prepared.seq,
        failure,
      },
    })

    if (failure.kind === 'timeout')
      throw new LlmError('模型请求超时', failure, { cause: error })

    throw error
  }
}
