import type { LlmFailure } from '../llm/error.ts'
import type { GenerateTextRequest, GenerateTextResult } from '../llm/types.ts'
import type { UserMessage } from '../message/user-message.ts'
import type { InboxSplice, ModelSelection } from './types.ts'

export interface TurnPosition {
  turn: number
}

export interface StepPosition extends TurnPosition {
  step: number
}

type AssistantMessage
  = | GenerateTextResult
    | { text: string, finishReason: 'aborted', usage: null }

export interface SessionEventMap {
  'agent/inbox/spliced': InboxSplice
  'model/selection': ModelSelection

  'turn/start': TurnPosition
  'step/start': StepPosition

  'system/message': { content: string }
  'user/message': UserMessage
  'request/prepared': StepPosition & {
    config: Readonly<Pick<GenerateTextRequest, 'provider' | 'model' | 'maxTokens'>>
  }
  'request/failed': {
    requestSeq: number
    failure: Readonly<LlmFailure | { kind: 'timeout' | 'unknown' }>
  }
  'assistant/message': AssistantMessage

  'step/end': StepPosition

  'turn/end': TurnPosition & {
    reason: 'completed' | 'max-tokens' | 'aborted' | 'error' | 'interrupted'
  }

  'session/end-seed': Record<string, never>
}

// 按事件名生成联合类型，避免把一种事件的数据传给另一种事件。
export type SessionEventInput = {
  [K in keyof SessionEventMap]: { readonly type: K, readonly data: Readonly<SessionEventMap[K]> }
}[keyof SessionEventMap]

export type SessionEvent = SessionEventInput & {
  readonly seq: number
  readonly time: number
}

export type SessionEventOf<K extends keyof SessionEventMap> = Extract<SessionEvent, { type: K }>
