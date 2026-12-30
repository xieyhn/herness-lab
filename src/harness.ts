import type { AgentLoop } from './agent/agent-loop.ts'
import type { Model } from './agent/model-catalog.ts'
import type { SessionCatalog, TurnSnapshot } from './agent/store.ts'
import type { AuthorizeTool, ToolDefinitions } from './agent/tool-catalog.ts'
import { streamText } from 'ai'
import { runAgentLoop } from './agent/agent-loop.ts'
import { createModelCatalog } from './agent/model-catalog.ts'
import { createRuntime } from './agent/runtime.ts'
import { createToolCatalog } from './agent/tool-catalog.ts'

interface HarnessOptions {
  sessionCatalog: SessionCatalog
  models: Model[]
  defaultModel: Model
  instructions: string
  tools: ToolDefinitions
  authorizeTool: AuthorizeTool
  maxSteps?: number
}

export function createHarness({
  sessionCatalog,
  models,
  defaultModel,
  instructions,
  tools,
  authorizeTool,
  maxSteps = 3,
}: HarnessOptions) {
  const modelCatalog = createModelCatalog(models)
  const defaultModelRef = modelCatalog.getModelRef(defaultModel)
  const { modelTools, prepareTool } = createToolCatalog(tools, authorizeTool)

  function createAgentLoop(snapshot: TurnSnapshot): AgentLoop {
    const model = modelCatalog.resolve(snapshot.model)

    return (input, control) => runAgentLoop({
      ...control,
      ...input,
      maxSteps,
      generate: (messages, signal) => streamText({
        model,
        instructions: snapshot.instructions,
        messages,
        tools: modelTools,
        abortSignal: signal,
        maxRetries: 0,

        // 由 requestModel 处理流中的错误，避免默认日志输出原始异常。
        onError: () => undefined,
      }),

      prepareTool,
    })
  }

  const runtime = createRuntime(sessionCatalog, {
    getModelRef: modelCatalog.getModelRef,
    instructions,
    createAgentLoop,
  })

  async function createSession({ model }: { model?: Model } = {}) {
    const ref = model
      ? modelCatalog.getModelRef(model)
      : defaultModelRef

    return runtime.createAndOpenSession(ref)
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
