import type { FinishReason, LanguageModelUsage, ModelMessage, streamText, ToolSet, TypedToolCall } from 'ai'
import type { ResponseMessage } from './messages.ts'
import { AISDKError, APICallError } from 'ai'

export type Generate<Tools extends ToolSet> = (
  messages: ModelMessage[],
  signal: AbortSignal,
) => ReturnType<typeof streamText<Tools>>

interface ModelCallBase {
  inputCount: number
  text: string
}

export interface ModelCallResponded extends ModelCallBase {
  status: 'responded'
  finishReason: FinishReason
  usage: LanguageModelUsage
  messages: ResponseMessage[]
}

interface ModelCallAborted extends ModelCallBase {
  status: 'aborted'
  usage?: LanguageModelUsage
}

interface ModelCallFailed extends ModelCallBase {
  status: 'request-failed'
  usage?: LanguageModelUsage
  httpStatus?: number
}

export type ModelCall = ModelCallResponded | ModelCallAborted | ModelCallFailed

export type ModelCallOutcome<Tools extends ToolSet>
  = { model: ModelCallResponded, toolCallsToPlan: TypedToolCall<Tools>[] }
    | { model: ModelCallAborted | ModelCallFailed, toolCallsToPlan: [] }

// SDK 会将参数错误等失败也写成 tool-result，仅检查 toolResults 会漏掉这些调用。
function collectAnsweredCallIds(modelMessages: ResponseMessage[]): Set<string> {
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
): Promise<ModelCallOutcome<Tools>> {
  const inputCount = messages.length
  let text = ''

  function aborted(): ModelCallOutcome<Tools> {
    return {
      model: { status: 'aborted', inputCount, text },
      toolCallsToPlan: [],
    }
  }

  function failed({ error, usage }: { error?: unknown, usage?: LanguageModelUsage }): ModelCallOutcome<Tools> {
    const model: ModelCallFailed = { status: 'request-failed', inputCount, text }
    if (usage)
      model.usage = usage
    if (APICallError.isInstance(error) && error.statusCode !== undefined)
      model.httpStatus = error.statusCode

    return { model, toolCallsToPlan: [] }
  }

  if (signal.aborted)
    return aborted()

  try {
    const generation = generate(messages, signal)

    for await (const part of generation.stream) {
      if (signal.aborted || part.type === 'abort')
        return aborted()

      if (part.type === 'error')
        return failed({ error: part.error })

      if (part.type === 'text-delta') {
        text += part.text
        onText(part.text)
      }
    }

    if (signal.aborted)
      return aborted()

    const result = await generation.finalStep
    text = result.text
    const calls = result.toolCalls

    // ID 冲突时无法确定结果属于哪次调用，包含 SDK 已回答的调用也要检查。
    if (new Set(calls.map(call => call.toolCallId)).size !== calls.length) {
      process.emitWarning('同一步内的工具调用 ID 重复，已停止本轮，未执行本步的本地工具', {
        code: 'AGENT_DUPLICATE_TOOL_CALL_ID',
      })
      return failed({ usage: result.usage })
    }

    const modelMessages = result.response.messages
    const answeredIds = collectAnsweredCallIds(modelMessages)
    const toolCallsToPlan = calls.filter(call =>
      !call.providerExecuted && !answeredIds.has(call.toolCallId),
    )

    return {
      model: {
        status: 'responded',
        inputCount,
        messages: modelMessages,
        text,
        finishReason: result.finishReason,
        usage: result.usage,
      },
      toolCallsToPlan,
    }
  }
  catch (error) {
    if (signal.aborted)
      return aborted()

    if (!AISDKError.isInstance(error))
      throw error

    return failed({ error })
  }
}
