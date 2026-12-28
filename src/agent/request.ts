import type { ModelContext } from '../llm/types.ts'
import type { SessionEventMap, SessionEventOf } from '../session/events.ts'
import type { TurnContext } from './types.ts'
import { LlmError } from '../llm/error.ts'

function describeFailure(error: unknown): SessionEventMap['request/failed']['failure'] {
  if (error instanceof LlmError)
    return error.failure

  if (error instanceof DOMException && error.name === 'TimeoutError')
    return { kind: 'timeout' }

  return { kind: 'unknown' }
}

export async function sendPreparedRequest(
  { agent, signal }: Pick<TurnContext, 'agent' | 'signal'>,
  prepared: SessionEventOf<'request/prepared' | 'compaction/prepared' | 'title/prepared'>,
  modelContext: ModelContext,
  onTextDelta?: (text: string) => void,
) {
  const { session } = agent
  const { config, budget } = prepared.data

  const timeout = AbortSignal.timeout(30_000)
  const requestSignal = AbortSignal.any([signal, timeout])

  try {
    requestSignal.throwIfAborted()

    if (budget.remainingInputTokens < 0) {
      throw new LlmError(
        `预计超出输入预算 ${-budget.remainingInputTokens} 个 Token，未发送请求`,
        { kind: 'context-budget-exceeded' },
      )
    }

    const result = await agent.ctx.llm.generate({
      ...config,
      ...modelContext,
      signal: requestSignal,
    }, onTextDelta)

    requestSignal.throwIfAborted()

    return result
  }
  catch (error) {
    if (!signal.aborted) {
      session.append({
        type: 'request/failed',
        data: {
          requestSeq: prepared.seq,
          failure: describeFailure(error),
        },
      })
    }

    throw error
  }
}
