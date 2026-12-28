import type { generateText, ModelMessage, StaticToolCall, ToolResultPart, ToolSet } from 'ai'

interface RunOptions<Tools extends ToolSet> {
  prompt: string
  maxSteps: number
  generateStep: (messages: ModelMessage[]) => ReturnType<typeof generateText<Tools>>
  executeTool: (call: StaticToolCall<Tools>) => Promise<ToolResultPart['output']>
}

export async function runAgent<Tools extends ToolSet>(options: RunOptions<Tools>) {
  const { prompt, maxSteps, generateStep, executeTool } = options

  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1)
    throw new RangeError(`maxSteps 必须是正整数`)

  const messages: ModelMessage[] = [
    { role: 'user', content: prompt },
  ]

  for (let step = 1; step <= maxSteps; step++) {
    const result = await generateStep(messages)

    messages.push(...result.responseMessages)

    if (result.finishReason !== 'tool-calls') {
      return {
        reason: result.finishReason,
        text: result.text,
        steps: step,
        messages,
      }
    }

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
      messages.push({ role: 'tool', content: results })
  }

  return {
    reason: 'step-limit' as const,
    text: '',
    steps: maxSteps,
    messages,
  }
}
