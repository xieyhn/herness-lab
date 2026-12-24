export interface ModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

export type SessionEventInput
  = | { type: 'model/selection', data: ModelSelection }
    | { type: 'turn/start', data: { turn: number } }
    | { type: 'step/start', data: { turn: number, step: number } }
    | { type: 'user/message', data: { content: string } }
    | { type: 'assistant/message', data: { content: string } }
    | { type: 'step/end', data: { turn: number, step: number } }
    | { type: 'turn/end', data: { turn: number, reason: 'completed' | 'aborted' } }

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
}
