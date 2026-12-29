import type { ToolResultPart, UserModelMessage } from 'ai'
import type { RunResult } from './run.ts'
import type { Turn } from './session.ts'
import type { StepRecord } from './step.ts'
import { assistantModelMessageSchema, toolModelMessageSchema, userModelMessageSchema } from 'ai'
import z from 'zod'

export interface StepStart {
  type: 'step-start'
  stepNo: number
  supplements: UserModelMessage[]
}

interface ToolInvocation {
  toolCallId: string
  toolName: string
  input: unknown
  position: number
}

type ToolOutput = ToolResultPart['output']

export type ToolProgress
  = | (ToolInvocation & { type: 'tool-start' })
    | (ToolInvocation & { type: 'tool-skipped', output: ToolOutput })
    | {
      type: 'tool-end'
      toolCallId: string
      outcome: 'returned' | 'skipped'
      output: ToolOutput
    }

export type Progress
  = | StepStart
    | ToolProgress
    | { type: 'step-end', step: StepRecord }

export type RecordProgress = (event: Progress) => Promise<void>

export interface TurnRecorder {
  record: RecordProgress
  finish: (turn: Turn<RunResult>) => Promise<void>
}

export interface SessionStore {
  id: string

  checkReady: () => Promise<void>

  getTurns: () => Promise<SavedTurn[]>

  prepareTurn: (userMessage: UserModelMessage) => TurnRecorder
}

export interface SessionSummary {
  id: string
  title: string
}

export interface SessionCatalog {
  defaults: SessionSelection

  create: (selection: SessionSelection) => Promise<string>

  list: () => Promise<SessionSummary[]>

  rename: (id: string, title: string) => Promise<void>

  open: (id: string) => Promise<SessionStore>

  getSelection: (id: string) => Promise<SessionSelection>

  setSelection: (id: string, selection: SessionSelection) => Promise<void>
}

export const selectionSchema = z.object({
  modelKey: z.string().min(1),
  presetKey: z.string().min(1),
})

export type SessionSelection = z.infer<typeof selectionSchema>

export interface TurnSnapshot extends SessionSelection {
  modelId: string
  instructions: string
  toolNames: string[]
}

export const savedTurnSchema = z.looseObject({
  userMessage: userModelMessageSchema,
  unusedSupplementCount: z.int().nonnegative(),
  reason: z.string(),
  text: z.string(),
  steps: z.array(z.looseObject({
    inputCount: z.int().nonnegative(),
    supplements: z.array(userModelMessageSchema),
    outputMessages: z.array(z.union([
      assistantModelMessageSchema,
      toolModelMessageSchema,
    ])),
    finishReason: z.string().nullable(),
    text: z.string(),
  })),
})

export type SavedTurn = z.infer<typeof savedTurnSchema>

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
