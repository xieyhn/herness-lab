import type { LanguageModelUsage, ToolResultPart, UserModelMessage } from 'ai'
import type { ModelRetry, PausedStep, Step, StepPause } from './agent-loop.ts'
import type { ApprovalReply, RecordedToolCall } from './approvals.ts'
import type { ModelRef } from './model-catalog.ts'
import type { ModelCall } from './model-request.ts'
import type { PauseRef, storedToolStatus, TurnPause } from './pauses.ts'
import type { TurnEnd } from './step-completion.ts'
import type { RecoveryData, ToolOutput } from './tool-catalog.ts'
import type { FullToolOutput, ToolOutputReader } from './tool-output.ts'
import type { ToolCallPlan } from './tool-plan.ts'
import { assistantModelMessageSchema, toolModelMessageSchema, userModelMessageSchema } from 'ai'
import z from 'zod'
import { assistantText } from './messages.ts'
import { modelRefSchema } from './model-catalog.ts'

export interface StepStart {
  type: 'step-start'
  stepNo: number
  inputCount: number
  supplements: UserModelMessage[]
}

export interface ModelEnd {
  type: 'model-end'
  model: ModelCall
  toolCallPlans: ToolCallPlan[]
  pauseId: string | null
  unusedSupplementCount: number
  hasPendingSupplements: boolean
}

const toolOutcomeSchema = z.enum(['returned', 'skipped'])

export type AttemptReason = 'initial' | 'retry'

export type ToolProgress
  = | { type: 'tool-start', toolCallId: string, reason: AttemptReason }
    | {
      type: 'tool-end'
      toolCallId: string
      outcome: z.infer<typeof toolOutcomeSchema>
      output: ToolResultPart['output']
      fullOutput?: FullToolOutput
    }

export type Progress = StepStart | ModelEnd | ToolProgress
  | { type: 'model-delta', text: string }

// 返回本次写入所属的轮次 ID，暂停后可直接定位原轮次。
export type RecordProgress = (event: Progress) => Promise<number>

export type TurnStarted = (turnId: number, requestCancellation: () => void) => void

export interface TurnRecorder {
  record: RecordProgress
  finish: (end: TurnEnd) => Promise<TurnEnd>
}

export interface StartTurnContext {
  model: ModelRef
  history: HistoryTurn[]
  lastTurnId: number | null
}

export interface StoredToolCall extends RecordedToolCall {
  status: z.infer<typeof storedToolStatus>
  recoveryData?: RecoveryData
  modelVisibleOutput?: ToolOutput
}

export type CancelOutcome
  = { status: 'finished', reason: 'aborted' }
    | { status: 'paused', pause: TurnPause }

export interface SkippedCall {
  toolCallId: string
  output: ToolOutput
}

export interface ReconciliationResult {
  status: 'reconciled' | 'unresolved'
  output: ToolOutput
  fullOutput?: FullToolOutput
}

export interface ResumedTurnRecorder extends TurnRecorder {
  saveReconciliation: (
    toolCallId: string,
    result: ReconciliationResult,
    end: TurnEnd | null,
  ) => Promise<TurnEnd | null>
  pauseForApproval: (ids: string[]) => Promise<StepPause>
}

export type StoredResumeStep = ModelRetry | { type: 'tools', step: PausedStep }

export interface ResumeTurnContext {
  snapshot: TurnSnapshot
  history: HistoryTurn[]
  userMessage: UserModelMessage
  completedSteps: Step[]
  resumeStep: StoredResumeStep
  replacePauseWithApproval: (ids: string[]) => Promise<StepPause>
  cancelRequested: boolean
  recordedToolCalls: StoredToolCall[]
  unusedSupplementCount: number
  claimPausedStep: (skipped: SkippedCall[], onStart: TurnStarted) => Promise<ResumedTurnRecorder>
}

export const profileIdSchema = z.string().regex(/\S/u)

export interface SessionStore {
  id: string
  profileId: string
  toolOutputs: ToolOutputReader
  recordActivity: (at: string) => Promise<void>
  setModel: (model: ModelRef) => Promise<void>
  loadStartContext: () => Promise<StartTurnContext>
  loadResumeContext: (ref: PauseRef) => Promise<ResumeTurnContext>
  repairInterruptedTurn: (turnId: number) => void
  createTurnRecorder: (
    userMessage: UserModelMessage,
    snapshot: TurnSnapshot,
    lastTurnId: number | null,
    onStart: TurnStarted,
  ) => TurnRecorder
}

type UnpausedState
  = | { status: 'idle' }
    | { status: 'running', turnId: number, cancelRequested: boolean }
    | { status: 'blocked', turnId: number, reason: 'repair-failed' | 'execution-unknown' }

export type SessionState = UnpausedState | {
  status: 'paused'
  pause: TurnPause
  cancelRequested: boolean
}

export type SessionStateSummary = UnpausedState | {
  status: 'paused'
  turnId: number
  pauseId: string
  reason: TurnPause['reason']
  pauseStatus: TurnPause['status']
  cancelRequested: boolean
}

export interface SessionListItem {
  id: string
  profileId: string
  title: string
  createdAt: string
  updatedAt: string
  lastActivityAt: string
  state: SessionStateSummary
}

export interface SessionOpening {
  store: SessionStore
  // 并发打开共享本次读取的状态，每个请求单独核对目标。
  assertCanOpen: (resumeRef?: PauseRef) => void
}

export class RuntimeInUseError extends Error {
  constructor() {
    super('该会话数据库正在被其他 Harness 使用')
  }
}

export interface RuntimeOwnership {
  release: () => void
}

export interface SessionCatalog {
  // 取得执行权后同步修复未结束轮次。查询时只把本实例仍在执行的轮次标为运行中。
  acquireRuntime: (runningTurn: (sessionId: string) => number | undefined) => RuntimeOwnership
  create: (model: ModelRef, profileId: string) => Promise<string>
  fork: (sourceId: string, turnId: number) => Promise<string>
  list: () => Promise<SessionListItem[]>
  rename: (id: string, title: string) => Promise<void>
  getTurns: (id: string) => Promise<SavedTurn[]>
  getSessionState: (sessionId: string) => Promise<SessionState>
  decideApproval: (ref: PauseRef, reply: ApprovalReply) => Promise<void>
  cancelTurn: (ref: PauseRef) => Promise<CancelOutcome>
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

export const localToolResultsSchema = z.preprocess(content => ({
  role: 'tool',
  content,
}), toolModelMessageSchema)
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
  localToolResults: localToolResultsSchema,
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

export const finishReason = z.enum([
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

const toolAttemptSchema = z.object({
  attemptNo: z.int().positive(),
  reason: z.enum(['initial', 'retry']),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime(),
  resumedPauseId: z.uuid().nullable(),
  approvalRequestId: z.uuid().nullable(),
}).and(z.discriminatedUnion('status', [
  z.object({
    status: z.literal('interrupted'),
  }),
  z.object({
    status: z.enum(['returned', 'skipped']),
    output: z.json(),
  }),
]))

export type ToolAttempt = z.infer<typeof toolAttemptSchema>

const savedStepSchema = storedStepSchema.extend({
  stepNo: z.int().positive(),
  modelAttempts: z.array(z.object({
    attemptNo: z.int().positive(),
    startedAt: z.iso.datetime(),
    finishedAt: z.iso.datetime(),
    status: z.enum([
      'responded',
      'request-failed',
      'aborted',
      'interrupted',
    ]),
    partialText: z.string(),
  })),

  localCalls: z.array(z.object({
    attempts: z.array(toolAttemptSchema),
    toolCallId: z.string(),
    toolName: z.string(),
    outcome: toolOutcomeSchema.or(z.enum(['reconciled', 'unresolved'])),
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
