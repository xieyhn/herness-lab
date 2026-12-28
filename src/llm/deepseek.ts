import type { AssistantBlock, ToolResultBlock } from '../message/types.ts'
import type { AdapterRequest, LlmAdapter, LlmResult, TokenUsage } from './types.ts'
import Anthropic from '@anthropic-ai/sdk'
import { LlmError } from './error.ts'

function createClient() {
  return new Anthropic({
    baseURL: `https://api.deepseek.com/anthropic`,
    apiKey: async () => {
      const key = process.env.DEEPSEEK_API_KEY?.trim()

      if (!key) {
        throw new LlmError('请先设置 DEEPSEEK_API_KEY', {
          kind: 'missing-credential',
        })
      }

      return key
    },
    authToken: null,
    maxRetries: 0,
    logLevel: 'off',
  })
}

function toDeepSeekBlock(block: AssistantBlock | ToolResultBlock): Anthropic.ContentBlockParam {
  switch (block.type) {
    case 'text':
      return block

    case 'tool-call':
      return {
        type: 'tool_use',
        id: block.id,
        name: block.name,
        input: block.input,
      }

    case 'tool-result':
      return {
        type: 'tool_result',
        tool_use_id: block.toolCallId,
        is_error: !block.outcome.ok,
        content: JSON.stringify(block.outcome),
      }
  }
}

function toDeepSeekMessages(history: AdapterRequest['messages']) {
  const messages: Anthropic.MessageParam[] = []

  for (const message of history) {
    const role = message.role === 'tool'
      ? 'user'
      : message.role

    const content = message.content.map(toDeepSeekBlock)
    const previous = messages.at(-1)

    if (previous?.role === role && Array.isArray(previous.content))
      previous.content.push(...content)
    else
      messages.push({ role, content })
  }

  return messages
}

function toDeepSeekRequest(request: AdapterRequest): Anthropic.MessageStreamParams {
  const tools = request.tools.map(({ name, description, parameters }): Anthropic.Tool => {
    return {
      name,
      description,
      input_schema: { ...parameters, type: 'object' },
    }
  })

  return {
    model: request.model,
    ...(tools.length > 0 && { tools }),
    ...(request.systemPrompt && { system: request.systemPrompt }),
    max_tokens: request.maxTokens,
    thinking: { type: 'disabled' },
    messages: toDeepSeekMessages(request.messages),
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

function toLlmResult(response: Anthropic.Message): LlmResult {
  const usage = toTokenUsage(response.usage)
  const content: LlmResult['content'] = []

  for (const block of response.content) {
    if (block.type === 'text') {
      content.push({ type: 'text', text: block.text })
    }
    else if (block.type === 'tool_use' && response.stop_reason !== 'max_tokens') {
      const { id, name, input } = block

      if (!id || !name)
        throw new LlmError('工具调用缺少 ID 或名称', { kind: 'invalid-response', usage })

      content.push({
        type: 'tool-call',
        id,
        name,
        input,
      })
    }
  }

  const calls = content.filter(block => block.type === 'tool-call')
  const hasCalls = calls.length > 0

  if (new Set(calls.map(call => call.id)).size !== calls.length)
    throw new LlmError('本次回答中的工具调用 ID 重复', { kind: 'invalid-response', usage })

  switch (response.stop_reason) {
    case 'tool_use': {
      if (!hasCalls)
        throw new LlmError('模型未返回工具调用', { kind: 'invalid-response', usage })

      return { content, finishReason: 'tool-calls', usage }
    }

    case 'end_turn':
    case 'stop_sequence': {
      if (hasCalls || !content.some(block => block.type === 'text' && block.text.trim()))
        throw new LlmError('模型返回的正文或结束原因无效', { kind: 'invalid-response', usage })

      return { content, finishReason: 'stop', usage }
    }
    case 'max_tokens': {
      return { content, finishReason: 'max-tokens', usage }
    }
    case 'refusal':
      throw new LlmError('DeepSeek 拒绝了本次请求', { kind: 'refusal', usage })

    default:
      throw new LlmError('DeepSeek 返回了不支持的结束原因', {
        kind: 'invalid-response',
        usage,
      })
  }
}

function readTextDelta(event: Anthropic.MessageStreamEvent) {
  if (event.type === 'content_block_start' && event.content_block.type === 'text')
    return event.content_block.text

  if (event.type === 'content_block_delta' && event.delta.type === 'text_delta')
    return event.delta.text
}

function readRetryAfterMs(headers?: Headers) {
  const value = headers?.get('retry-after')?.trim()

  if (!value)
    return

  const delayMs = /^\d+(?:\.\d+)?$/.test(value)
    ? Number(value) * 1000
    : Date.parse(value) - Date.now()

  if (Number.isFinite(delayMs) && delayMs > 0)
    return Math.ceil(delayMs)
}

function toDeepSeekError(error: unknown) {
  if (error instanceof LlmError)
    return error

  if (
    error instanceof Anthropic.AnthropicError
    && error.cause instanceof LlmError
  ) {
    return error.cause
  }

  if (error instanceof Anthropic.APIConnectionTimeoutError)
    return new LlmError('DeepSeek 连接超时', { kind: 'timeout' })

  if (error instanceof Anthropic.APIConnectionError)
    return new LlmError('DeepSeek 连接失败', { kind: 'connection' })

  if (error instanceof Anthropic.APIError) {
    const { status } = error
    const retryAfterMs = readRetryAfterMs(error.headers)

    const message = status === undefined
      ? 'DeepSeek 请求失败'
      : `DeepSeek 请求失败（HTTP ${status}）`

    return new LlmError(message, {
      kind: 'request',
      status,
      ...(retryAfterMs !== undefined && { retryAfterMs }),
    })
  }

  if (error instanceof Anthropic.AnthropicError) {
    return new LlmError('DeepSeek 流式响应读取失败', {
      kind: 'stream',
    })
  }

  return new Error('DeepSeek 调用失败')
}

export function createDeepSeekAdapter(): LlmAdapter {
  const client = createClient()

  return async function* (request) {
    const { signal } = request

    signal.throwIfAborted()

    const body = toDeepSeekRequest(request)

    try {
      const stream = client.messages.stream(body, { signal })

      for await (const event of stream) {
        signal.throwIfAborted()

        const text = readTextDelta(event)

        if (text)
          yield { type: 'text-delta', text }
      }

      const response = await stream.finalMessage()

      signal.throwIfAborted()

      const result = toLlmResult(response)

      yield { type: 'finish', result }
    }
    catch (error) {
      signal.throwIfAborted()
      throw toDeepSeekError(error)
    }
  }
}
