export interface AgentOptions {
  readonly provider?: string
  readonly model?: string
  readonly reasoningEffort?: string | undefined
}

export interface ModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

export class AgentModel {
  constructor(private readonly options: AgentOptions) {}

  current(): ModelSelection | undefined {
    const { provider, model, reasoningEffort } = this.options

    if (!provider || !model)
      return undefined

    if (reasoningEffort === undefined)
      return { provider, model }

    return { provider, model, reasoningEffort }
  }
}
