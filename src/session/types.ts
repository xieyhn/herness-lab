import type { UserMessage } from '../message/user-message.ts'
import type { SessionEvent } from './events.ts'

export type SessionMode = 'create' | 'restore'

export interface ModelSelection {
  provider: string
  model: string
  reasoningEffort?: string
}

export type InboxTarget = 'next-turn' | 'next-step'

export interface InboxSplice {
  target: InboxTarget
  start: number
  removedCount?: number
  outcome?: 'canceled'
  inserted: readonly UserMessage[]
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

export interface SessionListEntry extends Pick<SessionHeader, 'id' | 'createdAt'> {
  title: string | null
  blank: boolean
  lastPromptAt: number | null
}

export interface SessionDataService {
  list: () => SessionListEntry[]

  create: (id: string, meta?: SessionHeaderMeta) => Promise<SessionData>

  open: (id: string) => Promise<SessionData>
}
