import type { UserMessage } from '../message/user-message.ts'
import type { SessionEventMap, StepPosition } from '../session/events.ts'
import type { TurnContext } from './types.ts'
import { generateStepReply } from './request.ts'

async function runStep(
  context: TurnContext,
  position: StepPosition,
  messages: readonly UserMessage[],
) {
  const { agent, signal } = context
  const { session } = agent
  const selection = agent.model.current()

  if (!selection)
    throw new Error(`请先选择 Provider 和模型`)

  const prompt = agent.getPersonaPrefix()
  const history = await session.readEvents()

  const previousPrompt = history.findLast(event => event.type === 'system/message')

  signal.throwIfAborted()

  let streamedText = ''

  function publishDelta(text: string) {
    streamedText += text
    context.events.assistantDelta(position, text)
  }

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

    const result = await generateStepReply(
      context,
      position,
      selection,
      publishDelta,
    )

    signal.throwIfAborted()

    session.append({ type: 'assistant/message', data: result })

    return result.finishReason
  }
  catch (error) {
    if (signal.aborted && streamedText.trim()) {
      session.append({
        type: 'assistant/message',
        data: {
          text: streamedText,
          finishReason: 'aborted',
          usage: null,
        },
      })
    }

    throw error
  }
  finally {
    session.append({ type: 'step/end', data: position })
  }
}

export async function runTurn(context: TurnContext) {
  const { agent, signal } = context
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

      const finish = await runStep(context, { turn, step }, messages)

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
