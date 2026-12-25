import type { SessionEvent } from './session-data.ts'
import { advanceTurnBoundary, initialTurnBoundary } from './turn-boundary.ts'

export function buildInterruptedTurnClosers(
  history: readonly SessionEvent[],
): SessionEvent[] {
  const last = history.at(-1)

  if (!last)
    return []

  const boundary = history.reduce(advanceTurnBoundary, initialTurnBoundary)
  const { openTurnStartSeq, lastTurn: turn, lastStepBoundary } = boundary

  if (openTurnStartSeq === null)
    return []

  const closers: SessionEvent[] = []
  const nextSeq = last.seq + 1

  if (lastStepBoundary?.kind === 'start' && lastStepBoundary.seq > openTurnStartSeq) {
    closers.push({
      type: 'step/end',
      seq: nextSeq,
      time: last.time,
      data: {
        turn,
        step: lastStepBoundary.step,
      },
    })
  }

  closers.push({
    type: 'turn/end',
    seq: nextSeq + closers.length,
    time: last.time,
    data: {
      turn,
      reason: 'interrupted',
    },
  })

  return closers
}
