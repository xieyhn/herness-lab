import type { AgentLoop } from './agent/agent-loop.ts'
import type { Model } from './agent/model-catalog.ts'
import type { SessionCatalog, StoredSessionConfig } from './agent/store.ts'
import { streamText } from 'ai'
import { runAgentLoop } from './agent/agent-loop.ts'
import { createModelCatalog } from './agent/model-catalog.ts'
import { createRuntime } from './agent/runtime.ts'
import { executePackageTool, packageTools } from './tools/package-json.ts'

export interface SessionConfig {
  model: Model
  instructions: string
  toolNames: (keyof typeof packageTools)[]
}

export type CreateSessionOptions = Partial<SessionConfig>

interface ProjectHarnessOptions {
  sessionCatalog: SessionCatalog
  models: Model[]
  sessionDefaults: SessionConfig
  cwd: string
  maxSteps?: number
}

function isProjectTool(name: string): name is keyof typeof packageTools {
  return Object.hasOwn(packageTools, name)
}

function resolveToolNames(names: string[]) {
  return names.map((name) => {
    if (!isProjectTool(name))
      throw new Error(`项目工具「${name}」不可用`)

    return name
  })
}

export function createProjectHarness({
  sessionCatalog,
  models,
  sessionDefaults,
  cwd,
  maxSteps = 3,
}: ProjectHarnessOptions) {
  const modelCatalog = createModelCatalog(models)

  const defaults = {
    model: modelCatalog.getModelRef(sessionDefaults.model),
    instructions: sessionDefaults.instructions,
    toolNames: resolveToolNames(sessionDefaults.toolNames),
  }

  function createAgentLoop(config: StoredSessionConfig): AgentLoop {
    const model = modelCatalog.resolve(config.model)
    const instructions = config.instructions
    const toolNames = resolveToolNames(config.toolNames)

    return (input, control) => runAgentLoop({
      ...control,
      ...input,
      maxSteps,
      generate: (messages, signal) => streamText({
        model,
        instructions,
        messages,
        tools: packageTools,
        activeTools: toolNames,
        abortSignal: signal,
        maxRetries: 0,

        // 由 requestModel 处理流中的错误，避免默认日志输出原始异常。
        onError: () => undefined,
      }),

      async executeTool(call) {
        if (!toolNames.includes(call.toolName)) {
          return {
            type: 'error-text',
            value: '当前会话不允许调用该工具',
          }
        }

        return executePackageTool(cwd, call)
      },
    })
  }

  const runtime = createRuntime(sessionCatalog, {
    getModelRef: modelCatalog.getModelRef,
    createAgentLoop,
  })

  async function createSession(options: CreateSessionOptions = {}) {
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
