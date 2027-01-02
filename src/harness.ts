import type { Model, ModelRef } from './agent/model-catalog.ts'
import type { PreparedRun } from './agent/session.ts'
import type { SessionCatalog, TurnSnapshot } from './agent/store.ts'
import type { ToolDefinitions, ToolSessionContext } from './agent/tool-catalog.ts'
import type { ToolPolicies } from './agent/tool-plan.ts'
import type { Workspace } from './workspace/workspace.ts'
import { streamText } from 'ai'
import { runAgentLoop } from './agent/agent-loop.ts'
import { createModelCatalog } from './agent/model-catalog.ts'
import { createRuntime } from './agent/runtime.ts'
import { profileIdSchema } from './agent/store.ts'
import { createToolCatalog, createToolStateStore } from './agent/tool-catalog.ts'

export interface Profile<Inputs> {
  workspace: Workspace
  instructions: string
  tools: ToolPolicies<Inputs>
  defaultModel: Model
  additionalModels?: Model[]
}

interface HarnessOptions<Inputs> {
  sessionCatalog: SessionCatalog
  models: Model[]
  tools: ToolDefinitions<Inputs>
  resolveProfile: (profileId: string, signal: AbortSignal) => Promise<Profile<NoInfer<Inputs>>>
  maxSteps?: number
  maxConcurrentTools?: number
  maxToolOutputChars?: number
}

export function createHarness<Inputs extends Record<string, unknown>>({
  sessionCatalog,
  models,
  tools,
  resolveProfile,
  maxSteps = 3,
  maxConcurrentTools = 4,
  maxToolOutputChars = 8000,
}: HarnessOptions<Inputs>): ReturnType<typeof createRuntime> {
  if (!Number.isSafeInteger(maxConcurrentTools) || maxConcurrentTools < 1)
    throw new RangeError('maxConcurrentTools 必须是正整数')
  // 预算还需容纳结果 ID、格式、字符数和模型可用的错误提示。
  if (!Number.isSafeInteger(maxToolOutputChars) || maxToolOutputChars < 256)
    throw new RangeError('maxToolOutputChars 必须是至少 256 的安全整数')

  const modelCatalog = createModelCatalog(models)
  const { resolveHostPolicies, selectTools } = createToolCatalog(tools)
  const getHarnessToolState = createToolStateStore()

  async function loadProfile(profileId: string, signal: AbortSignal, selected?: Model) {
    const profile = await resolveProfile(profileIdSchema.parse(profileId), signal)
    const model = selected ?? profile.defaultModel
    const ref = modelCatalog.select(model, [
      profile.defaultModel,
      ...(profile.additionalModels ?? []),
    ])

    return { profile, model, ref }
  }

  function bindProfileTools(
    profile: Profile<Inputs>,
    context: ToolSessionContext,
    original?: TurnSnapshot,
  ) {
    return selectTools(profile.tools, {
      ...context,
      workspace: profile.workspace,
      getHarnessToolState,
      maxToolOutputChars,
    }, original?.toolPolicies)
  }

  return createRuntime(sessionCatalog, {
    // 外部结果可独立核对，继续轮次时才需要原模型。
    async prepareReconciliation(context, snapshot) {
      const profile = await resolveProfile(context.profileId, context.signal)
      context.signal.throwIfAborted()

      return bindProfileTools(profile, context, snapshot).getTool
    },

    async resolveModel(profileId, signal, model): Promise<ModelRef> {
      const { profile, ref } = await loadProfile(profileId, signal, model)
      resolveHostPolicies(profile.tools)
      return ref
    },

    async prepareRun({ source, ...context }): Promise<PreparedRun> {
      const selected = source.type === 'current'
        ? source.model
        : source.snapshot.model
      const { profile, model, ref } = await loadProfile(
        context.profileId,
        context.signal,
        modelCatalog.resolve(selected),
      )
      const original = source.type === 'snapshot'
        ? source.snapshot
        : undefined

      const { modelTools, getTool, toolPolicies } = bindProfileTools(profile, context, original)

      const snapshot: TurnSnapshot = original ?? {
        model: ref,
        instructions: profile.instructions,
        toolPolicies,
        maxSteps,
      }

      return {
        snapshot,
        getTool,

        agentLoop: input => runAgentLoop({
          ...input,
          maxSteps: snapshot.maxSteps,
          maxConcurrentTools,
          getTool,
          generate: (messages, abortSignal) => streamText({
            model,
            instructions: snapshot.instructions,
            messages,
            tools: modelTools,
            abortSignal,
            maxRetries: 0,
            // requestModel 处理流中的错误，避免 SDK 默认日志输出原始异常。
            onError: () => undefined,
          }),
        }),
      }
    },
  })
}
