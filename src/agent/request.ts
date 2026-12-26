import type { SessionEventMap, StepPosition } from '../session/events.ts'
import type { ModelSelection } from '../session/types.ts'
import type { TurnContext } from './types.ts'
import { LlmError } from '../llm/error.ts'
import { buildModelContext } from './model-context.ts'

function describeFailure(error: unknown): SessionEventMap['request/failed']['failure'] {
  if (error instanceof LlmError)
    return error.failure

  if (error instanceof DOMException && error.name === 'TimeoutError')
    return { kind: 'timeout' }

  return { kind: 'unknown' }
}

export async function generateStepReply(
  { agent, signal }: TurnContext,
  position: StepPosition,
  selection: ModelSelection,
  onTextDelta: (text: string) => void,
) {
  const { session } = agent
  const history = await session.readEvents()

  signal.throwIfAborted()

  const lastRequest = history.findLast(event => event.type === 'request/prepared')
  const maxTokens = agent.options.maxTokens ?? lastRequest?.data.config.maxTokens ?? 256
  const stepTools = agent.ctx.tools.captureForStep(agent.options.isToolVisible)

  const prepared = session.append({
    type: 'request/prepared',
    data: {
      ...position,
      config: {
        provider: selection.provider,
        model: selection.model,
        maxTokens,
        tools: stepTools.schemas,
      },
    },
  })

  const modelContext = buildModelContext(history, prepared.seq)
  const timeout = AbortSignal.timeout(30_000)
  const requestSignal = AbortSignal.any([signal, timeout])

  try {
    const result = await agent.ctx.llm.generate({
      ...prepared.data.config,
      ...modelContext,
      signal: requestSignal,
    }, onTextDelta)

    requestSignal.throwIfAborted()

    return { result, stepTools }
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
