import type { FinishReason, LanguageModelUsage, ModelMessage, ToolSet, TypedToolCall } from 'ai'
import type { StepActions, TurnControl } from './agent-loop.ts'
import type { ResponseMessage } from './messages.ts'
import { AISDKError, APICallError } from 'ai'

type Interruption = 'aborted' | 'request-failed'

export type ModelRequestSummary = {
  inputCount: number
  text: string
} & (
  | { finishReason: FinishReason, usage: LanguageModelUsage }
  | {
    finishReason: null
    usage: null
    interruption: Interruption
    httpStatus: number | undefined
  }
)

export type ModelRequestResult = ModelRequestSummary & {
  modelMessages: ResponseMessage[]
}

// SDK 会将参数错误等失败也写成 tool-result，仅检查 toolResults 会漏掉这些调用。
function collectAnsweredCallIds(modelMessages: ResponseMessage[]) {
  const answeredIds = new Set<string>()

  for (const message of modelMessages) {
    if (typeof message.content === 'string')
      continue

    for (const part of message.content) {
      if (part.type === 'tool-result')
        answeredIds.add(part.toolCallId)
    }
  }

  return answeredIds
}

export async function requestModel<Tools extends ToolSet>(
  messages: ModelMessage[],
  generate: StepActions<Tools>['generate'],
  { signal, onText }: TurnControl,
): Promise<{ modelResult: ModelRequestResult, pendingCalls: TypedToolCall<Tools>[] }> {
  const inputCount = messages.length
  let text = ''

  function interrupted(interruption: Interruption, error?: unknown) {
    const modelMessages: ResponseMessage[] = []

    if (text)
      modelMessages.push({ role: 'assistant', content: text })

    const modelResult: ModelRequestResult = {
      inputCount,
      modelMessages,
      text,
      finishReason: null,
      usage: null,
      interruption,
      httpStatus: APICallError.isInstance(error)
        ? error.statusCode
        : undefined,
    }

    return { modelResult, pendingCalls: [] }
  }

  if (signal.aborted)
    return interrupted('aborted')

  try {
    const generation = generate(messages, signal)

    for await (const part of generation.stream) {
      if (signal.aborted || part.type === 'abort')
        return interrupted('aborted')

      if (part.type === 'error')
        return interrupted('request-failed', part.error)

      if (part.type === 'text-delta') {
        text += part.text
        onText?.(part.text)
      }
    }

    if (signal.aborted)
      return interrupted('aborted')

    const result = await generation.finalStep
    const modelMessages = result.response.messages
    const answeredIds = collectAnsweredCallIds(modelMessages)
    const pendingCalls = result.toolCalls.filter(call =>
      !call.providerExecuted && !answeredIds.has(call.toolCallId),
    )

    return {
      modelResult: {
        inputCount,
        modelMessages,
        text: result.text,
        finishReason: result.finishReason,
        usage: result.usage,
      },
      pendingCalls,
    }
  }
  catch (error) {
    if (signal.aborted)
      return interrupted('aborted')

    if (!AISDKError.isInstance(error))
      throw error

    return interrupted('request-failed', error)
  }
}
