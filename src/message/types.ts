import type { JSONType } from 'zod'

export interface TextBlock {
  readonly type: 'text'
  readonly text: string
}

export interface ToolCallBlock {
  type: 'tool-call'
  id: string
  name: string
  input: unknown
}

export type AssistantBlock = TextBlock | ToolCallBlock

export interface ToolResultBlock {
  type: 'tool-result'
  toolCallId: string
  outcome: { ok: true, value: JSONType } | { ok: false, error: string }
}

export type ModelMessage
  = | { role: 'user', content: readonly TextBlock[] }
    | { role: 'assistant', content: AssistantBlock[] }
    | { role: 'tool', content: ToolResultBlock[] }
