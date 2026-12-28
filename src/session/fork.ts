import type { SessionEvent } from './events.ts'

function startsNewInput(event: SessionEvent) {
  return event.type === 'agent/inbox/spliced'
    || event.type === 'turn/start'
    || event.type === 'step/start'
    || event.type === 'user/message'
}

export function buildForkSeed(
  events: readonly SessionEvent[],
  agentPreset: string,
  turn?: number,
) {
  const end = events.findLast(event =>
    event.type === 'turn/end' && (turn === undefined || event.data.turn === turn),
  )

  if (!end)
    return

  let cut: SessionEvent = end

  if (turn === undefined) {
    for (const event of events.slice(end.seq + 1)) {
      if (startsNewInput(event))
        break

      cut = event
    }
  }

  const inheritedEventCount = cut.seq + 1
  const seed = events.slice(0, inheritedEventCount)

  seed.push({
    type: 'session/end-seed',
    seq: inheritedEventCount,
    time: cut.time,
    data: { inherited: true, agentPreset },
  })

  return { events: seed, inheritedEventCount }
}

export type ForkSeed = NonNullable<ReturnType<typeof buildForkSeed>>
