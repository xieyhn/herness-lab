import type { SessionEvent } from './events.ts'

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
    case 'step/end': {
      const started = event.type === 'step/start'

      return {
        ...state,
        lastStepStartSeq: started ? event.seq : state.lastStepStartSeq,
        lastStepBoundary: {
          kind: started ? 'start' : 'end',
          seq: event.seq,
          step: event.data.step,
        },
      }
    }

    default:
      return state
  }
}
