import type { FinishReason, LanguageModelUsage, ModelMessage, streamText, ToolSet, TypedToolCall } from 'ai'
import type { ResponseMessage } from './messages.ts'
import { AISDKError, APICallError } from 'ai'

type Interruption = 'aborted' | 'request-failed'

export type Generate<Tools extends ToolSet> = (
  messages: ModelMessage[],
  signal: AbortSignal,
) => ReturnType<typeof streamText<Tools>>

export type ModelRequestSummary = {
  inputCount: number
  text: string
} & (
  | { finishReason: FinishReason, usage: LanguageModelUsage }
  | {
    finishReason: null
    usage: LanguageModelUsage | null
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
  generate: Generate<Tools>,
  signal: AbortSignal,
  onText: (delta: string) => void,
): Promise<{ modelResult: ModelRequestResult, pendingCalls: TypedToolCall<Tools>[] }> {
  const inputCount = messages.length
  let text = ''

  function interrupted(
    interruption: Interruption,
    { error, usage }: { error?: unknown, usage?: LanguageModelUsage } = {},
  ) {
    const modelMessages: ResponseMessage[] = []

    if (text)
      modelMessages.push({ role: 'assistant', content: text })

    const modelResult: ModelRequestResult = {
      inputCount,
      modelMessages,
      text,
      finishReason: null,
      usage: usage ?? null,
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
        return interrupted('request-failed', { error: part.error })

      if (part.type === 'text-delta') {
        text += part.text
        onText(part.text)
      }
    }

    if (signal.aborted)
      return interrupted('aborted')

    const result = await generation.finalStep
    text = result.text
    const calls = result.toolCalls

    // ID 冲突时无法确定结果属于哪次调用，包含 SDK 已回答的调用也要检查。
    if (new Set(calls.map(call => call.toolCallId)).size !== calls.length) {
      process.emitWarning('同一步内的工具调用 ID 重复，已停止本轮，未执行本步的本地工具', {
        code: 'AGENT_DUPLICATE_TOOL_CALL_ID',
      })
      return interrupted('request-failed', { usage: result.usage })
    }

    const modelMessages = result.response.messages
    const answeredIds = collectAnsweredCallIds(modelMessages)
    const pendingCalls = calls.filter(call =>
      !call.providerExecuted && !answeredIds.has(call.toolCallId),
    )

    return {
      modelResult: {
        inputCount,
        modelMessages,
        text,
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

    return interrupted('request-failed', { error })
  }
}
