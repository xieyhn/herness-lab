import type { UserMessage } from '../message/user-message.ts'
import type { SessionEventMap, StepPosition } from '../session/events.ts'
import type { TurnContext } from './types.ts'
import { executeToolCalls } from './execute-tools.ts'
import { createModelSwitchNotice } from './model.ts'
import { generateStepReply } from './step-reply.ts'

async function runStep(
  context: TurnContext,
  position: StepPosition,
  messages: readonly UserMessage[],
) {
  const { agent, signal } = context
  const { session } = agent

  const selection = agent.model.requireCurrent()
  agent.model.select(selection)

  const history = await session.readEvents()
  const preset = agent.ctx.agentPresets.current(session)
  const prompt = agent.ctx.systemPrompt.build(preset, agent.options)
  const previousPrompt = history.findLast(event => event.type === 'system/message')

  signal.throwIfAborted()

  let streamedText = ''
  let assistantRecorded = false

  function publishDelta(text: string) {
    streamedText += text
    context.events.assistantDelta(position, text)
  }

  session.append({ type: 'step/start', data: position })

  try {
    if (previousPrompt?.data.content !== prompt) {
      session.append({
        type: 'system/message',
        data: { content: prompt },
      })
    }

    for (const message of messages) {
      session.append({ type: 'user/message', data: message })
    }

    const lastRequest = history.findLast(
      event => event.type === 'request/prepared',
    )

    const notice = createModelSwitchNotice(lastRequest?.data.config, selection)

    if (notice) {
      session.append({ type: 'user/message', data: notice })
    }

    const { result, stepTools } = await generateStepReply(
      context,
      position,
      selection,
      publishDelta,
    )

    signal.throwIfAborted()

    session.append({ type: 'assistant/message', data: result })

    assistantRecorded = true

    if (result.finishReason === 'tool-calls') {
      const calls = result.content.filter(block => block.type === 'tool-call')

      await executeToolCalls(context, position, calls, stepTools)
    }

    return result.finishReason
  }
  catch (error) {
    if (!assistantRecorded && signal.aborted && streamedText.trim()) {
      session.append({
        type: 'assistant/message',
        data: {
          content: [
            { type: 'text', text: streamedText },
          ],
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
  const { maxStepsPerTurn } = agent.options
  const turn = agent.ctx.agents.turnBoundaryOf(session).lastTurn + 1

  let reason: SessionEventMap['turn/end']['reason'] = 'completed'
  let step = 0

  agent.ctx.agentPresets.recordForTurn(session)

  session.append({
    type: 'turn/start',
    data: { turn, maxStepsPerTurn },
  })

  try {
    while (true) {
      signal.throwIfAborted()

      const isFirstStep = step === 0
      const target = isFirstStep ? 'next-turn' : 'next-step'
      const messages = inbox.claim(target, turn)

      if (isFirstStep && !messages.length)
        break

      step += 1

      const finishReason = await runStep(context, { turn, step }, messages)

      signal.throwIfAborted()

      if (finishReason === 'max-tokens')
        reason = 'max-tokens'

      const needsNextStep = finishReason === 'tool-calls' || inbox.nextStep.length > 0

      if (!needsNextStep)
        break

      if (step >= maxStepsPerTurn) {
        reason = 'step-limit'
        break
      }
    }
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
