import type { ModelSelection, SessionEvent } from './session-data.ts'
import type { Session } from './session.ts'

export interface AgentOptions {
  readonly provider?: string
  readonly model?: string
  readonly reasoningEffort?: string | undefined
}

function sameSelection(
  previous: ModelSelection | null,
  next: ModelSelection,
) {
  return previous !== null
    && previous.provider === next.provider
    && previous.model === next.model
    && previous.reasoningEffort === next.reasoningEffort
}

export function advanceModelSelection(
  current: ModelSelection | null,
  event: SessionEvent,
): ModelSelection | null {
  if (event.type !== 'model/selection' || sameSelection(current, event.data))
    return current

  return event.data
}

function toSelection(
  provider: string,
  model: string,
  reasoningEffort?: string,
): ModelSelection {
  if (reasoningEffort === undefined)
    return { provider, model }

  return { provider, model, reasoningEffort }
}

export class AgentModel {
  constructor(
    private readonly options: AgentOptions,
    private readonly session: Session,
    private readonly readSelection: () => ModelSelection | null,
  ) {}

  current(): ModelSelection | undefined {
    // 拿到当前用户选择过的模型信息
    const recorded = this.readSelection()

    if (recorded !== null)
      return { ...recorded }

    const { provider, model, reasoningEffort } = this.options

    if (!provider || !model)
      return undefined

    return toSelection(provider, model, reasoningEffort)
  }

  select(selection: ModelSelection) {
    if (sameSelection(this.readSelection(), selection))
      return

    const { provider, model, reasoningEffort } = selection

    this.session.append({
      type: 'model/selection',
      data: toSelection(provider, model, reasoningEffort),
    })
  }
}
