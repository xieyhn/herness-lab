import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test'

export function toolModel(toolName: string, input: object = {}, duplicateId = false) {
  return batchModel([
    { toolName, input },
  ], duplicateId)
}

interface MockToolCall {
  toolName: string
  input: object
}

export function batchModel(requests: MockToolCall[], duplicateId = false) {
  return scriptedModel(prompt => prompt.at(-1)?.role === 'tool'
    ? []
    : requests, duplicateId)
}

type Prompt = MockLanguageModelV4['doStreamCalls'][number]['prompt']

export function scriptedModel(select: (prompt: Prompt) => MockToolCall[], duplicateId = false) {
  let sequence = 0
  return new MockLanguageModelV4({
    async doStream({ prompt }) {
      const requests = select(prompt)
      const done = requests.length === 0
      const reason = done ? 'stop' : 'tool-calls'

      const calls = requests.map(({ toolName, input }) => ({
        type: 'tool-call' as const,
        toolCallId: `call-${++sequence}`,
        toolName,
        input: JSON.stringify(input),
      }))

      if (duplicateId && calls[0])
        calls.push(calls[0])

      const parts = done
        ? [
            { type: 'text-start' as const, id: 't' },
            { type: 'text-delta' as const, id: 't', delta: 'OK' },
            { type: 'text-end' as const, id: 't' },
          ]
        : calls

      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          ...parts,
          {
            type: 'finish',
            finishReason: { unified: reason, raw: reason },
            usage: {
              inputTokens: {
                total: 1,
                noCache: 1,
                cacheRead: 0,
                cacheWrite: 0,
              },
              outputTokens: { total: 1, text: 1, reasoning: 0 },
            },
          },
        ]),
      }
    },
  })
}
