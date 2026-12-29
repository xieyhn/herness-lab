import type { FinishReason, LanguageModelUsage, ModelMessage, StaticToolCall, streamText, ToolResultPart, ToolSet } from 'ai'
import type { ResponseMessage } from './messages.ts'
import { AISDKError, APICallError } from 'ai'

export interface RunControl {
  signal: AbortSignal
  onText?: (delta: string) => void
}

export interface StepActions<Tools extends ToolSet> {
  generate: (messages: ModelMessage[], signal: AbortSignal) => ReturnType<typeof streamText<Tools>>
  executeTool: (call: StaticToolCall<Tools>) => Promise<ToolResultPart['output']>
}

type Interruption = 'aborted' | 'request-failed'

export type StepRecord = {
  inputCount: number
  outputMessages: ResponseMessage[]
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

export async function requestModel<Tools extends ToolSet>(
  messages: ModelMessage[],
  generate: StepActions<Tools>['generate'],
  { signal, onText }: RunControl,
): Promise<{ step: StepRecord, calls: StaticToolCall<Tools>[] }> {
  const inputCount = messages.length
  let text = ''

  function interrupted(interruption: Interruption, error?: unknown) {
    const outputMessages: ResponseMessage[] = []

    if (text)
      outputMessages.push({ role: 'assistant', content: text })

    const step: StepRecord = {
      inputCount,
      outputMessages,
      text,
      finishReason: null,
      usage: null,
      interruption,
      httpStatus: APICallError.isInstance(error)
        ? error.statusCode
        : undefined,
    }

    return { step, calls: [] }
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

    return {
      step: {
        inputCount,
        outputMessages: result.response.messages,
        text: result.text,
        finishReason: result.finishReason,
        usage: result.usage,
      },
      calls: result.staticToolCalls,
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
