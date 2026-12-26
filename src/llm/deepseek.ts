import type { AdapterRequest, GenerateTextResult, LlmAdapter, TokenUsage } from './types.ts'
import Anthropic from '@anthropic-ai/sdk'
import { LlmError } from './error.ts'

function createClient() {
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim()

  if (!apiKey)
    throw new Error(`请先设置 DEEPSEEK_API_KEY`)

  return new Anthropic({
    baseURL: `https://api.deepseek.com/anthropic`,
    apiKey,
    authToken: null,
    maxRetries: 0,
  })
}

function toDeepSeekRequest(request: AdapterRequest): Anthropic.MessageCreateParamsNonStreaming {
  return {
    model: request.model,
    ...(request.systemPrompt && { system: request.systemPrompt }),
    max_tokens: request.maxTokens,
    stream: false,
    thinking: { type: 'disabled' },
    messages: request.messages.map(({ role, content }) => ({
      role,
      content: [...content],
    })),
  }
}

function toTokenUsage(usage: Anthropic.Usage): TokenUsage {
  const uncachedInputTokens = usage.input_tokens
  const cacheReadTokens = usage.cache_read_input_tokens ?? 0
  const cacheWriteTokens = usage.cache_creation_input_tokens ?? 0
  const outputTokens = usage.output_tokens

  return {
    uncachedInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    totalTokens: uncachedInputTokens + cacheReadTokens + cacheWriteTokens + outputTokens,
  }
}

function toTextResult(response: Anthropic.Message): GenerateTextResult {
  const usage = toTokenUsage(response.usage)

  const text = response.content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')

  switch (response.stop_reason) {
    case 'end_turn':
    case 'stop_sequence': {
      if (!text.trim())
        throw new LlmError('DeepSeek 没有返回文本', { kind: 'invalid-response', usage })

      return {
        text,
        finishReason: 'stop',
        usage,
      }
    }
    case 'max_tokens': {
      return {
        text,
        finishReason: 'max-tokens',
        usage,
      }
    }
    case 'refusal':
      throw new LlmError('DeepSeek 拒绝了本次请求', { kind: 'refusal', usage })
    default:
      throw new LlmError(`文本请求不支持此结束原因 ${response.stop_reason}`, {
        kind: 'invalid-response',
        usage,
      })
  }
}

export function createDeepSeekAdapter(): LlmAdapter {
  let client: Anthropic | undefined

  return async (request) => {
    client ??= createClient()

    const { signal } = request
    const body = toDeepSeekRequest(request)

    let response: Anthropic.Message

    try {
      response = await client.messages.create(body, { signal })
    }
    catch (error) {
      signal.throwIfAborted()

      if (error instanceof Anthropic.APIError) {
        throw new LlmError('DeepSeek 请求失败', { kind: 'request', status: error.status }, { cause: error })
      }

      throw error
    }

    return toTextResult(response)
  }
}
