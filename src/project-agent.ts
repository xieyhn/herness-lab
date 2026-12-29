import type { StepActions } from './agent/step.ts'
import type { SessionCatalog, SessionSelection, TurnSnapshot } from './agent/store.ts'
import type { ModelCatalog } from './models.ts'
import { streamText } from 'ai'
import { runAgent } from './agent/run.ts'
import { createAgentRuntime } from './agent/runtime.ts'
import { executePackageTool, packageTools } from './tools/package-json.ts'

interface ProjectAgentOptions {
  catalog: SessionCatalog
  models: ModelCatalog
  cwd: string
  maxSteps?: number
}

interface ProjectPreset {
  instructions: string
  toolNames: (keyof typeof packageTools)[]
}

const presets = new Map<string, ProjectPreset>([
  [
    'project-v1',
    {
      instructions: '首次查询项目依赖和脚本时，分别调用对应工具。回顾之前的查询时，引用本次对话中已有的工具结果。没有记录就明确说明。用户要求重新核实时再调用工具。',
      toolNames: ['read_dependencies', 'check_package_script'],
    },
  ],
  [
    'deps-v1',
    {
      instructions: '只回答依赖版本问题。首次查询调用依赖工具，超出范围时说明限制。',
      toolNames: ['read_dependencies'],
    },
  ],
])

export function createProjectAgent({ catalog, models, cwd, maxSteps = 3 }: ProjectAgentOptions) {
  function resolveSelection(selection: SessionSelection) {
    const model = models.get(selection.modelKey)
    const preset = presets.get(selection.presetKey)

    if (!model || !preset)
      throw new Error(`所选模型或预设不可用`)

    const snapshot = {
      ...selection,
      modelId: model.modelId,
      instructions: preset.instructions,
      toolNames: [...preset.toolNames],
    } satisfies TurnSnapshot

    return { model, snapshot }
  }

  return createAgentRuntime(
    catalog,
    resolveSelection,
    async (config, input, control) => {
      const { model, snapshot } = config
      const { instructions, toolNames } = snapshot

      const actions: StepActions<typeof packageTools> = {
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
              value: '当前预设不允许调用该工具',
            }
          }

          return executePackageTool(cwd, call)
        },
      }

      const result = await runAgent({
        ...control,
        ...actions,
        ...input,
        maxSteps,
      })

      return {
        ...result,
        ...snapshot,
      }
    },
  )
}
