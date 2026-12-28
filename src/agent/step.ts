import type { FinishReason, generateText, LanguageModelUsage, ModelMessage, StaticToolCall, ToolResultPart, ToolSet } from 'ai'
import { AISDKError, APICallError } from 'ai'

export interface StepActions<Tools extends ToolSet> {
  generate: (messages: ModelMessage[]) => ReturnType<typeof generateText<Tools>>
  executeTool: (call: StaticToolCall<Tools>) => Promise<ToolResultPart['output']>
}

export type StepRecord = {
  inputCount: number
  outputMessages: ModelMessage[]
  text: string
} & (
  | { finishReason: FinishReason, usage: LanguageModelUsage }
  | { finishReason: null, usage: null, httpStatus: number | undefined }
)

export async function runStep<Tools extends ToolSet>(
  messages: ModelMessage[],
  { generate, executeTool }: StepActions<Tools>,
): Promise<StepRecord> {
  const inputCount = messages.length

  let result

  try {
    result = await generate(messages)
  }
  catch (error) {
    if (!AISDKError.isInstance(error))
      throw error

    return {
      inputCount,
      outputMessages: [],
      text: '',
      finishReason: null,
      usage: null,
      httpStatus: APICallError.isInstance(error)
        ? error.statusCode
        : undefined,
    }
  }

  const outputMessages: ModelMessage[] = [...result.responseMessages]

  if (result.finishReason === 'tool-calls') {
    const results: ToolResultPart[] = []

    for (const call of result.staticToolCalls) {
      results.push({
        type: 'tool-result',
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        output: await executeTool(call),
      })
    }

    if (results.length)
      outputMessages.push({ role: 'tool', content: results })
  }

  return {
    inputCount,
    outputMessages,
    text: result.text,
    finishReason: result.finishReason,
    usage: result.usage,
  }
}
