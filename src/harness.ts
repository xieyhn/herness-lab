import type { Model } from './agent/model-catalog.ts'
import type { SessionCatalog, TurnSnapshot } from './agent/store.ts'
import type { ToolDefinitions } from './agent/tool-catalog.ts'
import { streamText } from 'ai'
import { runAgentLoop } from './agent/agent-loop.ts'
import { createModelCatalog } from './agent/model-catalog.ts'
import { createRuntime } from './agent/runtime.ts'
import { profileIdSchema } from './agent/store.ts'
import { createToolCatalog } from './agent/tool-catalog.ts'

export interface Profile<Name extends string, Resource> {
  resource: Resource
  instructions: string
  tools: Name[]
  defaultModel: Model
  additionalModels?: Model[]
}

interface HarnessOptions<Inputs, Resource> {
  sessionCatalog: SessionCatalog
  models: Model[]
  tools: ToolDefinitions<Inputs, Resource>
  resolveProfile: (profileId: string, signal: AbortSignal) => Promise<Profile<keyof Inputs & string, Resource>>
  maxSteps?: number
  maxConcurrentTools?: number
}

export function createHarness<Inputs extends Record<string, unknown>, Resource>({
  sessionCatalog,
  models,
  tools,
  resolveProfile,
  maxSteps = 3,
  maxConcurrentTools = 4,
}: HarnessOptions<Inputs, Resource>): ReturnType<typeof createRuntime> {
  if (!Number.isSafeInteger(maxConcurrentTools) || maxConcurrentTools < 1)
    throw new RangeError('maxConcurrentTools 必须是正整数')

  const modelCatalog = createModelCatalog(models)
  const { validateTools, selectTools } = createToolCatalog(tools)

  async function loadProfile(profileId: string, signal: AbortSignal, selected?: Model) {
    const profile = await resolveProfile(profileIdSchema.parse(profileId), signal)
    const model = selected ?? profile.defaultModel
    const ref = modelCatalog.select(model, [
      profile.defaultModel,
      ...(profile.additionalModels ?? []),
    ])

    return { profile, model, ref }
  }

  return createRuntime(sessionCatalog, {
    async resolveModel(profileId, signal, model) {
      const { profile, ref } = await loadProfile(profileId, signal, model)
      validateTools(profile.tools)
      return ref
    },

    async prepareRun({ sessionId, profileId, signal, model: selected }) {
      const { profile, model, ref } = await loadProfile(profileId, signal, modelCatalog.resolve(selected))

      const { modelTools, getTool } = selectTools(profile.tools, {
        sessionId,
        profileId,
        signal,
        resource: profile.resource,
      })

      const snapshot: TurnSnapshot = {
        model: ref,
        instructions: profile.instructions,
        toolNames: Object.keys(modelTools),
      }

      return {
        snapshot,

        agentLoop: input => runAgentLoop({
          ...input,
          maxSteps,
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
