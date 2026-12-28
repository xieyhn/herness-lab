import type { SessionEvent } from '../session/events.ts'
import type { Session } from '../session/session.ts'
import type { ModelSelection } from '../session/types.ts'
import type { AgentOptions } from './types.ts'
import { createUserMessage } from '../message/user-message.ts'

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

export function createModelSwitchNotice(
  previous: ModelSelection | undefined,
  selected: ModelSelection,
) {
  if (!previous)
    return

  if (
    previous.provider === selected.provider
    && previous.model === selected.model
  ) {
    return
  }

  const from = `${previous.provider}/${previous.model}`
  const to = `${selected.provider}/${selected.model}`

  return createUserMessage(
    `\n[模型切换提示：上一次主请求使用 ${from}，接下来由 ${to} 继续对话。]`,
    'model-selection',
  )
}

export class AgentModel {
  constructor(
    private readonly options: AgentOptions,
    private readonly session: Session,
    private readonly readSelection: () => ModelSelection | null,
  ) {}

  current(): ModelSelection | undefined {
    const recorded = this.readSelection()

    if (recorded !== null)
      return { ...recorded }

    const { provider, model, reasoningEffort } = this.options

    if (!provider || !model)
      return undefined

    return toSelection(provider, model, reasoningEffort)
  }

  requireCurrent() {
    const selection = this.current()

    if (!selection)
      throw new Error(`请先选择 Provider 和模型`)

    return selection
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
