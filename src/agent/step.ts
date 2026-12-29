import type { FinishReason, LanguageModelUsage, ModelMessage, StaticToolCall, streamText, ToolResultPart, ToolSet } from 'ai'
import type { RecordProgress } from './store.ts'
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
  outputMessages: ModelMessage[]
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

type StepExecution = StepRecord & {
  localResults?: ToolResultPart[]
}

export async function runStep<Tools extends ToolSet>(
  messages: ModelMessage[],
  { generate, executeTool, signal, onText }: StepActions<Tools> & RunControl,
  record: RecordProgress,
): Promise<StepExecution> {
  const inputCount = messages.length
  let text = ''

  function interrupted(interruption: Interruption, error?: unknown): StepRecord {
    const outputMessages: ModelMessage[] = []

    if (text)
      outputMessages.push({ role: 'assistant', content: text })

    return {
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
  }

  function skippedToolOutput(): ToolResultPart['output'] {
    return {
      type: 'error-text',
      value: '用户已停止，本次调用未执行',
    }
  }

  async function runTool(call: StaticToolCall<Tools>, position: number) {
    const { toolCallId, toolName, input } = call

    const invocation = {
      toolCallId,
      toolName,
      input,
      position,
    }

    if (signal.aborted) {
      const output = skippedToolOutput()

      await record({ type: 'tool-skipped', ...invocation, output })

      return output
    }

    await record({ type: 'tool-start', ...invocation })

    const skipped = signal.aborted

    const output = skipped
      ? skippedToolOutput()
      : await executeTool(call)

    await record({
      type: 'tool-end',
      toolCallId,
      outcome: skipped ? 'skipped' : 'returned',
      output,
    })

    return output
  }

  if (signal.aborted)
    return interrupted('aborted')

  let result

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

    result = await generation.finalStep
  }
  catch (error) {
    if (signal.aborted)
      return interrupted('aborted')

    if (!AISDKError.isInstance(error))
      throw error

    return interrupted('request-failed', error)
  }

  const localResults: ToolResultPart[] = []

  if (result.finishReason === 'tool-calls') {
    for (const [position, call] of result.staticToolCalls.entries()) {
      const output = await runTool(call, position)

      localResults.push({
        type: 'tool-result',
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        output,
      })
    }
  }

  return {
    inputCount,
    outputMessages: result.response.messages,
    localResults,
    text: result.text,
    finishReason: result.finishReason,
    usage: result.usage,
  }
}
