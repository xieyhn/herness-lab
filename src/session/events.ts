import type { JSONType } from 'zod'
import type { ContextBudget } from '../llm/context-budget.ts'
import type { RequestFailure } from '../llm/error.ts'
import type { LlmConfig, LlmResult, ModelContext } from '../llm/types.ts'
import type { ModelMessage, TextBlock, ToolCallBlock, ToolResultBlock } from '../message/types.ts'
import type { UserMessage } from '../message/user-message.ts'
import type { ToolResultPage } from '../tools/types.ts'
import type { InboxSplice, ModelSelection } from './types.ts'

export interface TurnPosition {
  turn: number
}

export interface StepPosition extends TurnPosition {
  step: number
}

type AssistantMessage
  = | LlmResult
    | { content: TextBlock[], finishReason: 'aborted', usage: null }

interface RequestSettings {
  config: LlmConfig
  budget: ContextBudget
}

export type UserModelMessage = Extract<ModelMessage, { role: 'user' }>

export type SummaryDecision
  = | { status: 'applied', message: UserModelMessage }
    | { status: 'incomplete' | 'not-shorter' }

export interface SessionEventMap {
  'agent/inbox/spliced': InboxSplice
  'agent-preset/selected': { agentPreset: string }
  'model/selection': ModelSelection

  'turn/start': TurnPosition & { maxStepsPerTurn: number }
  'step/start': StepPosition

  'system/message': { content: string }
  'user/message': UserMessage

  'request/prepared': StepPosition & RequestSettings & {
    firstIncludedTurn: number
    summarySeq: number | null
  }

  'title/prepared': RequestSettings & {
    messageSeq: number
    context: ModelContext
  }

  'title/result': {
    requestSeq: number
    usage: LlmResult['usage']
    status: 'accepted' | 'discarded'
  }

  'session/title':
    | { source: 'fallback', title: string, messageSeq: number }
    | { source: 'model', title: string, requestSeq: number }
    | { source: 'user', title: string }

  'compaction/prune': {
    inputTokensBefore: number
    replacements: { targetSeq: number, value: JSONType }[]
  }

  'compaction/prepared': RequestSettings & {
    trigger:
      | { kind: 'manual' }
      | {
        kind: 'pressure'
        inputTokens: number
        thresholdTokens: number
      }

    throughTurn: number
    instruction: UserModelMessage
  }

  'compaction/result': SummaryDecision & {
    requestSeq: number
    usage: LlmResult['usage']
  }

  'request/started': {
    requestSeq: number
  }

  'request/queued': {
    requestSeq: number
    retry: number
  }

  'request/retry-scheduled': {
    requestSeq: number
    retry: number
    delayMs: number
    failure: RequestFailure
  }

  'request/retry-started': {
    requestSeq: number
    retry: number
  }

  'request/failed': {
    requestSeq: number
    failure: RequestFailure
  }

  'assistant/message': AssistantMessage

  'tool/call': StepPosition & { call: ToolCallBlock }
  'tool/result': StepPosition & { result: ToolResultBlock, preview?: ToolResultPage }

  'step/end': StepPosition

  'turn/end': TurnPosition & {
    reason: 'completed' | 'step-limit' | 'max-tokens' | 'aborted' | 'error' | 'interrupted'
  }

  'session/end-seed':
    | { inherited?: false }
    | { inherited: true, agentPreset: string }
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
