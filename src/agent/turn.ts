import type { UserMessage } from '../message/user-message.ts'
import type { SessionEventMap, StepPosition } from '../session/events.ts'
import type { Agent } from './types.ts'
import { buildModelContext } from './model-context.ts'

async function runStep(
  agent: Agent,
  position: StepPosition,
  messages: readonly UserMessage[],
  signal: AbortSignal,
) {
  const { session } = agent
  const selection = agent.model.current()

  if (!selection)
    throw new Error(`请先选择 Provider 和模型`)

  const prompt = agent.getPersonaPrefix()
  const history = await session.readEvents()

  const previousPrompt = history.findLast(event => event.type === 'system/message')

  signal.throwIfAborted()

  session.append({ type: 'step/start', data: position })

  try {
    agent.model.select(selection)

    if (previousPrompt?.data.content !== prompt) {
      session.append({
        type: 'system/message',
        data: { content: prompt },
      })
    }

    for (const message of messages) {
      session.append({ type: 'user/message', data: message })
    }

    const context = buildModelContext(await session.readEvents())
    const timeout = AbortSignal.timeout(30_000)
    const result = await agent.ctx.llm.generateText({
      ...context,
      provider: selection.provider,
      model: selection.model,
      maxTokens: agent.options.maxTokens ?? 256,
      signal: AbortSignal.any([signal, timeout]),
    })

    session.append({ type: 'assistant/message', data: result })

    return result.finishReason
  }
  finally {
    session.append({ type: 'step/end', data: position })
  }
}

export async function runTurn(agent: Agent, signal: AbortSignal) {
  const { session, inbox } = agent
  const turn = agent.ctx.agents.turnBoundaryOf(session).lastTurn + 1

  let reason: SessionEventMap['turn/end']['reason'] = 'completed'
  let step = 0

  session.append({
    type: 'turn/start',
    data: { turn },
  })

  try {
    do {
      signal.throwIfAborted()

      const target = step === 0
        ? 'next-turn'
        : 'next-step'

      const messages = inbox.claim(target, turn)

      if (!messages.length)
        break

      step += 1

      const finish = await runStep(agent, { turn, step }, messages, signal)

      if (finish === 'max-tokens')
        reason = 'max-tokens'

      signal.throwIfAborted()
    }
    while (inbox.nextStep.length > 0)
  }
  catch (error) {
    reason = signal.aborted ? 'aborted' : 'error'
    inbox.returnClaims()
    throw error
  }
  finally {
    session.append({
      type: 'turn/end',
      data: { turn, reason },
    })
  }
}
