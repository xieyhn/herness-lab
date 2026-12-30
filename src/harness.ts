import type { AgentLoop } from './agent/agent-loop.ts'
import type { Model } from './agent/model-catalog.ts'
import type { SessionCatalog, StoredSessionConfig } from './agent/store.ts'
import type { ToolCatalog } from './agent/tool-catalog.ts'
import { streamText } from 'ai'
import { runAgentLoop } from './agent/agent-loop.ts'
import { createModelCatalog } from './agent/model-catalog.ts'
import { createRuntime } from './agent/runtime.ts'
import { resolveTools, selectTools } from './agent/tool-catalog.ts'

type ToolName<Tools extends ToolCatalog> = keyof Tools & string

export interface AgentDefinition<Tools extends ToolCatalog> {
  model: Model
  instructions: string
  tools: Tools
  defaultToolNames: ToolName<Tools>[]
}

export interface CreateSessionOptions<Tools extends ToolCatalog> {
  model?: Model
  instructions?: string
  toolNames?: ToolName<Tools>[]
}

interface HarnessOptions<Tools extends ToolCatalog> {
  sessionCatalog: SessionCatalog
  models: Model[]
  agent: AgentDefinition<Tools>
  maxSteps?: number
}

export function createHarness<Tools extends ToolCatalog>({
  sessionCatalog,
  models,
  agent,
  maxSteps = 3,
}: HarnessOptions<Tools>) {
  const modelCatalog = createModelCatalog(models)

  function resolveToolNames(names: string[]) {
    return Array.from(resolveTools(agent.tools, names).keys())
  }

  const defaults = {
    model: modelCatalog.getModelRef(agent.model),
    instructions: agent.instructions,
    toolNames: resolveToolNames(agent.defaultToolNames),
  }

  function createAgentLoop(config: StoredSessionConfig): AgentLoop {
    const model = modelCatalog.resolve(config.model)
    const instructions = config.instructions
    const { modelTools, executeTool } = selectTools(agent.tools, config.toolNames)

    return (input, control) => runAgentLoop({
      ...control,
      ...input,
      maxSteps,
      generate: (messages, signal) => streamText({
        model,
        instructions,
        messages,
        tools: modelTools,
        abortSignal: signal,
        maxRetries: 0,

        // 由 requestModel 处理流中的错误，避免默认日志输出原始异常。
        onError: () => undefined,
      }),

      executeTool,
    })
  }

  const runtime = createRuntime(sessionCatalog, {
    getModelRef: modelCatalog.getModelRef,
    createAgentLoop,
  })

  async function createSession(options: CreateSessionOptions<Tools> = {}) {
    return runtime.createAndOpenSession({
      model: options.model
        ? modelCatalog.getModelRef(options.model)
        : defaults.model,
      instructions: options.instructions ?? defaults.instructions,
      toolNames: resolveToolNames(options.toolNames ?? defaults.toolNames),
    })
  }

  return {
    createSession,
    forkSession: runtime.forkSession,
    openSession: runtime.openSession,
    releaseSession: runtime.releaseSession,
    listSessions: runtime.listSessions,
    renameSession: runtime.renameSession,
    getTurns: runtime.getTurns,
    close: runtime.close,
  }
}
