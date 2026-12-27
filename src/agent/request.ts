import type { ModelContext } from '../llm/types.ts'
import type { SessionEventMap, SessionEventOf, StepPosition } from '../session/events.ts'
import type { ModelSelection } from '../session/types.ts'
import type { TurnContext } from './types.ts'
import { LlmError } from '../llm/error.ts'
import { prepareModelContext } from './model-context.ts'

function describeFailure(error: unknown): SessionEventMap['request/failed']['failure'] {
  if (error instanceof LlmError)
    return error.failure

  if (error instanceof DOMException && error.name === 'TimeoutError')
    return { kind: 'timeout' }

  return { kind: 'unknown' }
}

export async function sendPreparedRequest(
  { agent, signal }: Pick<TurnContext, 'agent' | 'signal'>,
  prepared: SessionEventOf<'request/prepared' | 'compaction/prepared'>,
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

export async function generateStepReply(
  context: TurnContext,
  position: StepPosition,
  selection: ModelSelection,
  onTextDelta: (text: string) => void,
) {
  const { agent, signal } = context
  const { session } = agent
  const history = await session.readEvents()

  signal.throwIfAborted()

  const lastRequest = history.findLast(event => event.type === 'request/prepared')
  const maxTokens = agent.options.maxTokens ?? lastRequest?.data.config.maxTokens ?? 256
  const stepTools = agent.ctx.tools.captureForStep(agent.options.isToolVisible)

  const config = {
    provider: selection.provider,
    model: selection.model,
    maxTokens,
    tools: stepTools.schemas,
  }

  const { modelContext, ...contextInfo } = prepareModelContext(history, config, agent.options)

  const prepared = session.append({
    type: 'request/prepared',
    data: {
      ...position,
      ...contextInfo,
      config,
    },
  })

  const result = await sendPreparedRequest(
    context,
    prepared,
    modelContext,
    onTextDelta,
  )

  return { result, stepTools }
}
