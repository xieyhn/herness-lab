import type { UserMessage } from './user-message.ts'

export interface ModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

export type InboxTarget = 'next-turn' | 'next-step'

export interface InboxSplice {
  readonly target: InboxTarget
  readonly start: number
  readonly removedCount?: number
  readonly outcome?: 'canceled'
  readonly inserted: readonly UserMessage[]
}

export type SessionEventInput
  = | { type: 'agent/inbox/spliced', data: InboxSplice }
    | { type: 'model/selection', data: ModelSelection }
    | { type: 'turn/start', data: { turn: number } }
    | { type: 'step/start', data: { turn: number, step: number } }
    | { type: 'user/message', data: UserMessage }
    | { type: 'assistant/message', data: { content: string } }
    | { type: 'step/end', data: { turn: number, step: number } }
    | { type: 'turn/end', data: { turn: number, reason: 'completed' | 'aborted' | 'error' | 'interrupted' } }
    | { type: 'session/end-seed', data: Record<string, never> }

export type SessionEvent = SessionEventInput & {
  readonly seq: number
  readonly time: number
}

export interface SessionHeader {
  readonly version: number
  readonly id: string
  readonly createdAt: number
  readonly isSeeded: boolean
  readonly cwd?: string
}

export type SessionHeaderMeta = Pick<SessionHeader, 'cwd'>

export interface SessionData {
  readonly header: SessionHeader
  readonly seq: number

  append: (events: readonly SessionEvent[]) => void

  readEvents: () => Promise<readonly SessionEvent[]>

  flush: () => Promise<void>

  close: () => Promise<void>
}

export interface SessionDataService {
  create: (id: string, meta?: SessionHeaderMeta) => Promise<SessionData>

  open: (id: string) => Promise<SessionData>
}
