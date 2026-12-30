import type { ToolCallPart, ToolResultPart, UserModelMessage } from 'ai'
import type { AgentLoopResult } from './agent-loop.ts'
import type { ModelRef } from './model-catalog.ts'
import type { ModelRequestResult } from './model-request.ts'
import { assistantModelMessageSchema, toolModelMessageSchema, userModelMessageSchema } from 'ai'
import z from 'zod'
import { assistantText, buildStepMessages } from './messages.ts'
import { modelRefSchema } from './model-catalog.ts'

export interface StepStart {
  type: 'step-start'
  stepNo: number
  supplements: UserModelMessage[]
}

export interface ModelEnd {
  type: 'model-end'
  modelResult: ModelRequestResult
  calls: ToolCallPart[]
}

const toolOutcomeSchema = z.enum(['returned', 'skipped'])

export type ToolProgress
  = | { type: 'tool-start', toolCallId: string }
    | {
      type: 'tool-end'
      toolCallId: string
      outcome: z.infer<typeof toolOutcomeSchema>
      output: ToolResultPart['output']
    }

export type Progress = StepStart | ModelEnd | ToolProgress

export type RecordProgress = (event: Progress) => Promise<void>

export interface TurnEnd {
  reason: AgentLoopResult['reason']
  text: string
  unusedSupplementCount: number
}

export interface TurnRecorder {
  record: RecordProgress
  finish: (end: TurnEnd) => Promise<void>
}

export interface TurnContext {
  model: ModelRef
  history: HistoryTurn[]
  lastTurnId: number | null
}

export const profileIdSchema = z.string().regex(/\S/u)

export interface SessionStore {
  id: string
  profileId: string
  recordActivity: (at: string) => Promise<void>
  setModel: (model: ModelRef) => Promise<void>
  loadTurnContext: () => Promise<TurnContext>
  prepareTurn: (
    userMessage: UserModelMessage,
    snapshot: TurnSnapshot,
    lastTurnId: number | null,
  ) => TurnRecorder
}

export interface SessionListItem {
  id: string
  profileId: string
  title: string
  createdAt: string
  updatedAt: string
  lastActivityAt: string
}

export interface SessionCatalog {
  create: (model: ModelRef, profileId: string) => Promise<string>
  fork: (sourceId: string, turnId: number) => Promise<string>
  list: () => Promise<SessionListItem[]>
  rename: (id: string, title: string) => Promise<void>
  getTurns: (id: string) => Promise<SavedTurn[]>
  open: (id: string) => Promise<SessionStore>
}

const turnSnapshotSchema = z.object({
  model: modelRefSchema,
  instructions: z.string(),
  toolNames: z.array(z.string().min(1)),
})

export type TurnSnapshot = z.infer<typeof turnSnapshotSchema>

const count = z.int().nonnegative()

const stepMessages = z.object({
  supplements: z.array(userModelMessageSchema),
  modelMessages: z.array(z.union([
    assistantModelMessageSchema,
    toolModelMessageSchema,
  ])),
  localResults: z.preprocess(content => ({ role: 'tool', content }), toolModelMessageSchema),
}).transform(({ supplements, modelMessages, localResults }) => ({
  supplements,
  outputMessages: buildStepMessages(modelMessages, localResults.content),
}))

export const historyTurnSchema = z.object({
  id: z.int().positive(),
  userMessage: userModelMessageSchema,
  steps: z.array(stepMessages).min(1),
})

export type HistoryTurn = z.infer<typeof historyTurnSchema>

const savedStepSchema = z.object({
  stepNo: z.int().positive(),
  inputCount: count,
  messages: stepMessages,
  localCalls: z.array(z.object({
    toolCallId: z.string(),
    toolName: z.string(),
    outcome: toolOutcomeSchema,
  })),
  finishReason: z.string().nullable(),
  interruption: z.enum(['aborted', 'request-failed']).nullable(),
  httpStatus: z.int().nullable(),
  usage: z.object({
    inputTokens: count.nullable(),
    outputTokens: count.nullable(),
    totalTokens: count.nullable(),
    details: z.record(z.string(), z.json()),
  }).nullable(),
}).transform(({ messages, ...step }) => ({
  ...step,
  ...messages,
  text: assistantText(messages.outputMessages),
}))

export const savedTurnSchema = historyTurnSchema.extend({
  ...turnSnapshotSchema.shape,
  ownerSessionId: z.string().min(1),
  turnNo: z.int().positive(),
  unusedSupplementCount: count,
  reason: z.string().min(1),
  text: z.string(),
  steps: z.array(savedStepSchema).min(1),
})

export type SavedTurn = z.infer<typeof savedTurnSchema>

export class TurnConflictError extends Error {}

export class IncompleteTurnError extends Error {}

export function automaticTitle(prompt: unknown) {
  const text = typeof prompt === 'string'
    ? prompt.trim().replace(/\s+/gu, ' ')
    : ''

  return Array.from(text)
    .slice(0, 32)
    .join('')
    .trimEnd() || '新会话'
}
