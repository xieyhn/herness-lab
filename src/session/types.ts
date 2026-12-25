import type { UserMessage } from '../message/user-message.ts'
import type { SessionEvent } from './events.ts'

export type SessionMode = 'create' | 'restore'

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
