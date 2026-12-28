import type { SessionEvent } from '../session/events.ts'
import z from 'zod'

const presetSchema = z.strictObject({
  persona: z.string().trim().min(1),
  includeEnvironment: z.boolean(),
  tools: z.union([
    z.literal('all'),
    z.array(z.string()),
  ]),
})

export const presetConfig = z.strictObject({
  defaultId: z.string().min(1),
  presets: z.record(z.string().min(1), presetSchema),
})

export type AgentPreset = z.infer<typeof presetSchema>

export type PresetState = {
  id: string
  locked: boolean
} | null

export function advancePreset(
  state: PresetState,
  event: SessionEvent,
): PresetState {
  if (state?.locked)
    return state

  if (event.type === 'session/end-seed' && event.data.inherited)
    return { id: event.data.agentPreset, locked: true }

  if (event.type === 'agent-preset/selected')
    return { id: event.data.agentPreset, locked: false }

  if (event.type === 'turn/start' && state)
    return { ...state, locked: true }

  return state
}
