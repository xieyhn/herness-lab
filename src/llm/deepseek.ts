import type { LlmAdapter } from './types.ts'
import Anthropic from '@anthropic-ai/sdk'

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

export function createDeepSeekAdapter(): LlmAdapter {
  let client: Anthropic | undefined

  return async ({ model, messages, maxTokens, signal }) => {
    client ??= createClient()

    const response = await client.messages.create({
      model,
      max_tokens: maxTokens,
      stream: false,
      thinking: { type: 'disabled' },
      messages: messages.map(({ role, content }) => ({
        role,
        content: [...content],
      })),
    }, { signal })

    if (response.stop_reason !== 'end_turn')
      throw new Error(`DeepSeek 未正常结束回答，原因是 ${response.stop_reason}`)

    const text = response.content
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join('')

    if (!text.trim())
      throw new Error(`DeepSeek 没有返回文本`)

    return text
  }
}
