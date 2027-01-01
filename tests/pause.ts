import type { TurnPause } from '../src/agent/pauses.ts'
import type { SessionState } from '../src/agent/store.ts'

export async function getPause(
  harness: { getSessionState: (id: string) => Promise<SessionState> },
  sessionId: string,
): Promise<TurnPause | null> {
  const state = await harness.getSessionState(sessionId)
  return state.status === 'paused'
    ? state.pause
    : null
}
