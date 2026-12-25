import type { SessionEvent } from './session-data.ts'

export interface TurnBoundary {
  readonly lastTurn: number

  readonly openTurnStartSeq: number | null

  readonly lastStepStartSeq: number | null

  readonly lastStepBoundary: {
    readonly kind: 'start' | 'end'
    readonly seq: number
    readonly step: number
  } | null
}

export const initialTurnBoundary = Object.freeze<TurnBoundary>({
  lastTurn: 0,
  openTurnStartSeq: null,
  lastStepStartSeq: null,
  lastStepBoundary: null,
})

export function advanceTurnBoundary(
  state: TurnBoundary,
  event: SessionEvent,
): TurnBoundary {
  switch (event.type) {
    case 'turn/start':
      return {
        ...state,
        lastTurn: event.data.turn,
        openTurnStartSeq: event.seq,
      }

    case 'turn/end':
      return {
        ...state,
        openTurnStartSeq: null,
      }

    case 'step/start':
      return {
        ...state,
        lastStepStartSeq: event.seq,
        lastStepBoundary: {
          kind: 'start',
          seq: event.seq,
          step: event.data.step,
        },
      }

    case 'step/end':
      return {
        ...state,
        lastStepBoundary: {
          kind: 'end',
          seq: event.seq,
          step: event.data.step,
        },
      }

    default:
      return state
  }
}
