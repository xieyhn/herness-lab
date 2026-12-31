import type { LanguageModelUsage, ToolResultPart, UserModelMessage } from 'ai'
import type { AgentLoopFinished, PausedStep, Step } from './agent-loop.ts'
import type { ApprovalReply, PausedTurnRef, RecordedToolCall, StepApprovalDetails } from './approvals.ts'
import type { ModelRef } from './model-catalog.ts'
import type { ModelCall } from './model-request.ts'
import type { ToolCallPlan } from './tool-plan.ts'
import { assistantModelMessageSchema, toolModelMessageSchema, userModelMessageSchema } from 'ai'
import z from 'zod'
import { assistantText } from './messages.ts'
import { modelRefSchema } from './model-catalog.ts'

export interface StepStart {
  type: 'step-start'
  stepNo: number
  supplements: UserModelMessage[]
}

export interface ModelEnd {
  type: 'model-end'
  model: ModelCall
  toolCallPlans: ToolCallPlan[]
  pause: { unusedSupplementCount: number } | null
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

// 返回本次写入所属的轮次 ID，暂停后可直接定位原轮次。
export type RecordProgress = (event: Progress) => Promise<number>

export type TurnEnd = Pick<AgentLoopFinished, 'reason' | 'text' | 'unusedSupplementCount'>

export interface TurnRecorder {
  record: RecordProgress
  finish: (end: TurnEnd) => Promise<void>
}

export interface StartTurnContext {
  model: ModelRef
  history: HistoryTurn[]
  lastTurnId: number | null
}

export interface ResumeTurnContext {
  snapshot: TurnSnapshot
  history: HistoryTurn[]
  userMessage: UserModelMessage
  completedSteps: Step[]
  pausedStep: PausedStep
  recordedToolCalls: RecordedToolCall[]
  unusedSupplementCount: number
  claimPausedStep: (toolCallIdsToSkip: string[]) => Promise<TurnRecorder>
}

export const profileIdSchema = z.string().regex(/\S/u)

export interface SessionStore {
  id: string
  profileId: string
  recordActivity: (at: string) => Promise<void>
  setModel: (model: ModelRef) => Promise<void>
  loadStartContext: () => Promise<StartTurnContext>
  loadResumeContext: (ref: PausedTurnRef) => Promise<ResumeTurnContext>
  createTurnRecorder: (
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

export interface SessionOpening {
  store: SessionStore
  // 并发打开共享本次读取的状态，每个请求单独核对目标。
  assertCanOpen: (resumeRef?: PausedTurnRef) => void
}

export interface SessionCatalog {
  create: (model: ModelRef, profileId: string) => Promise<string>
  fork: (sourceId: string, turnId: number) => Promise<string>
  list: () => Promise<SessionListItem[]>
  rename: (id: string, title: string) => Promise<void>
  getTurns: (id: string) => Promise<SavedTurn[]>
  getStepApprovalDetails: (sessionId: string) => Promise<StepApprovalDetails | null>
  decideApproval: (sessionId: string, reply: ApprovalReply) => Promise<void>
  cancelTurn: (ref: PausedTurnRef) => Promise<void>
  open: (id: string) => Promise<SessionOpening>
}

export const turnSnapshotSchema = z.object({
  model: modelRefSchema,
  instructions: z.string(),
  toolPolicies: z.record(z.string().min(1), z.enum(['allow', 'deny', 'ask', 'dynamic'])),
  maxSteps: z.int().positive(),
})

export type TurnSnapshot = z.infer<typeof turnSnapshotSchema>

export interface TurnDetails {
  userMessage: UserModelMessage
  model: ModelRef
  instructions: string
  toolNames: string[]
  maxSteps: number
}

export function getTurnDetails(snapshot: TurnSnapshot, userMessage: UserModelMessage): TurnDetails {
  return {
    userMessage,
    model: snapshot.model,
    instructions: snapshot.instructions,
    toolNames: Object.keys(snapshot.toolPolicies),
    maxSteps: snapshot.maxSteps,
  }
}

const count = z.int().nonnegative()

const localToolResults = z.preprocess(content => ({ role: 'tool', content }), toolModelMessageSchema)
  .transform(({ content }, ctx) => {
    if (content.every(part => part.type === 'tool-result'))
      return content

    ctx.addIssue({ code: 'custom', message: '本地工具结果中包含非结果消息' })
    return z.NEVER
  })

const responseMessages = z.array(z.union([assistantModelMessageSchema, toolModelMessageSchema]))
const stepMessages = z.object({
  supplements: z.array(userModelMessageSchema),
  model: z.object({ messages: responseMessages }),
  localToolResults,
})

export const historyTurnSchema = z.object({
  id: z.int().positive(),
  userMessage: userModelMessageSchema,
  steps: z.array(stepMessages).min(1),
})

export type HistoryTurn = z.infer<typeof historyTurnSchema>

const usageSchema = z.object({
  inputTokens: count.nullable(),
  outputTokens: count.nullable(),
  totalTokens: count.nullable(),
  details: z.object({
    inputTokenDetails: z.object({
      noCacheTokens: count.optional(),
      cacheReadTokens: count.optional(),
      cacheWriteTokens: count.optional(),
    }),
    outputTokenDetails: z.object({
      textTokens: count.optional(),
      reasoningTokens: count.optional(),
    }),
    raw: z.record(z.string(), z.json()).optional(),
  }),
}).transform(({ inputTokens, outputTokens, totalTokens, details }): LanguageModelUsage => {
  const { inputTokenDetails: input, outputTokenDetails: output, raw } = details
  return {
    inputTokens: inputTokens ?? undefined,
    outputTokens: outputTokens ?? undefined,
    totalTokens: totalTokens ?? undefined,
    inputTokenDetails: {
      noCacheTokens: input.noCacheTokens,
      cacheReadTokens: input.cacheReadTokens,
      cacheWriteTokens: input.cacheWriteTokens,
    },
    outputTokenDetails: {
      textTokens: output.textTokens,
      reasoningTokens: output.reasoningTokens,
    },
    ...(raw && { raw }),
  }
})

const modelFields = z.object({
  inputCount: count,
  messages: responseMessages,
})

const finishReason = z.enum([
  'stop',
  'length',
  'content-filter',
  'tool-calls',
  'error',
  'interrupted',
  'other',
])

const storedModelSchema = z.discriminatedUnion('interruption', [
  modelFields.extend({
    interruption: z.null(),
    finishReason,
    usage: usageSchema,
    httpStatus: z.null(),
  }),
  modelFields.extend({
    interruption: z.literal('aborted'),
    finishReason: z.null(),
    usage: usageSchema.nullable(),
    httpStatus: z.null(),
  }),
  modelFields.extend({
    interruption: z.literal('request-failed'),
    finishReason: z.null(),
    usage: usageSchema.nullable(),
    httpStatus: z.int().nullable(),
  }),
]).transform((row): ModelCall => {
  const { inputCount, messages, usage } = row
  const text = assistantText(messages)
  if (row.interruption === null) {
    return {
      status: 'responded',
      inputCount,
      text,
      messages,
      finishReason: row.finishReason,
      usage: row.usage,
    }
  }

  return {
    status: row.interruption,
    inputCount,
    text,
    ...(usage && { usage }),
    ...(row.httpStatus !== null && { httpStatus: row.httpStatus }),
  }
})

export const storedStepSchema = stepMessages.extend({ model: storedModelSchema })

const savedStepSchema = storedStepSchema.extend({
  stepNo: z.int().positive(),
  localCalls: z.array(z.object({
    toolCallId: z.string(),
    toolName: z.string(),
    outcome: toolOutcomeSchema,
  })),
})

export const savedTurnSchema = historyTurnSchema.extend({
  ...turnSnapshotSchema.shape,
  ownerSessionId: z.string().min(1),
  turnNo: z.int().positive(),
  unusedSupplementCount: count,
  reason: finishReason.exclude(['tool-calls']).or(z.enum(['aborted', 'request-failed', 'step-limit'])),
  text: z.string(),
  steps: z.array(savedStepSchema).min(1),
}).transform(turn => ({
  ...getTurnDetails(turn, turn.userMessage),
  id: turn.id,
  ownerSessionId: turn.ownerSessionId,
  turnNo: turn.turnNo,
  steps: turn.steps,
  reason: turn.reason,
  text: turn.text,
  unusedSupplementCount: turn.unusedSupplementCount,
}))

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
