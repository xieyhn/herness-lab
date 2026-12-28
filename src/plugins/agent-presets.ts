import type { Context } from '@deepseek-ai/cordis'
import type { AgentPreset, PresetState } from '../agent/preset.ts'
import type { Agent } from '../agent/types.ts'
import type { SessionEvent } from '../session/events.ts'
import type { Session } from '../session/session.ts'
import { Service } from '@deepseek-ai/cordis'
import { advancePreset, presetConfig } from '../agent/preset.ts'
import { SessionProjection } from '../session/projection.ts'
import { frozenSnapshot } from '../shared/snapshot.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    agentPresets: AgentPresetService
  }
}

export default class AgentPresetService extends Service {
  private defaultId: string
  private presets: Map<string, AgentPreset>
  private selections: SessionProjection<PresetState>

  constructor(ctx: Context, config: unknown) {
    super(ctx, 'agentPresets')

    const { defaultId, presets } = presetConfig.parse(config)

    this.defaultId = defaultId
    this.presets = new Map(Object.entries(frozenSnapshot(presets)))

    this.requirePreset(defaultId)

    this.selections = new SessionProjection(ctx, null, advancePreset)
  }

  private requirePreset(id: string) {
    const preset = this.presets.get(id)

    if (!preset)
      throw new Error(`找不到会话预设 ${id}`)

    return preset
  }

  current(session: Session) {
    const state = this.selections.stateOf(session)

    return this.requirePreset(state?.id ?? this.defaultId)
  }

  prepare(session: Session, history: readonly SessionEvent[]) {
    this.selections.prepare(session, history)

    this.current(session)
  }

  options(agent: Agent) {
    const state = this.selections.stateOf(agent.session)

    return {
      current: state?.id ?? this.defaultId,
      locked: agent.status === 'running' || state?.locked === true,
      ids: Array.from(this.presets.keys()),
    }
  }

  private record(session: Session, id: string) {
    session.append({
      type: 'agent-preset/selected',
      data: { agentPreset: id },
    })
  }

  select(agent: Agent, id: string) {
    if (this.options(agent).locked)
      return 'locked'

    if (!this.presets.has(id))
      return 'unknown'

    if (this.selections.stateOf(agent.session)?.id !== id)
      this.record(agent.session, id)

    return 'selected'
  }

  recordForTurn(session: Session) {
    if (!this.selections.stateOf(session))
      this.record(session, this.defaultId)
  }
}
