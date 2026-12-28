import type { StepPosition } from '../session/events.ts'
import type { ModelSelection } from '../session/types.ts'
import type { TurnContext } from './types.ts'
import { compactIfNeeded } from './compact-history.ts'
import { prepareModelContext } from './model-context.ts'
import { sendPreparedRequest } from './request.ts'

export async function generateStepReply(
  context: TurnContext,
  position: StepPosition,
  selection: ModelSelection,
  onTextDelta: (text: string) => void,
) {
  const { agent, signal } = context
  const { session } = agent

  const events = await session.readEvents()

  signal.throwIfAborted()

  const lastRequest = events.findLast(event => event.type === 'request/prepared')
  const maxTokens = agent.options.maxTokens ?? lastRequest?.data.config.maxTokens ?? 256
  const { tools } = agent.ctx.agentPresets.current(session)
  const stepTools = agent.ctx.tools.captureForStep((name) => {
    if (tools !== 'all' && !tools.includes(name))
      return false

    return agent.options.isToolVisible?.(name) ?? true
  })

  const config = {
    provider: selection.provider,
    model: selection.model,
    maxTokens,
    tools: stepTools.schemas,
  }

  const history = await compactIfNeeded(context, events, config)

  signal.throwIfAborted()

  const { modelContext, ...contextInfo } = prepareModelContext(
    history,
    config,
    agent.options,
  )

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
