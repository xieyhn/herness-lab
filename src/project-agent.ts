import type { deepSeek, DeepSeekLanguageModelChatOptions } from '@ai-sdk/deepseek'
import type { StepActions } from './agent/step.ts'
import type { SessionCatalog } from './agent/store.ts'
import { streamText } from 'ai'
import { runAgent } from './agent/run.ts'
import { createAgentRuntime } from './agent/runtime.ts'
import { executePackageTool, packageTools } from './tools/package-json.ts'

interface ProjectAgentOptions {
  catalog: SessionCatalog
  model: ReturnType<typeof deepSeek>
  cwd: string
  maxSteps?: number
}

export function createProjectAgent({ catalog, model, cwd, maxSteps = 3 }: ProjectAgentOptions) {
  const instructions = '首次查询项目依赖和脚本时，分别调用对应工具。回顾之前的查询时，引用本次对话中已有的工具结果。没有记录就明确说明。用户要求重新核实时再调用工具。'

  const actions: StepActions<typeof packageTools> = {
    generate: (messages, signal) => streamText({
      model,
      instructions,
      messages,
      tools: packageTools,
      abortSignal: signal,
      maxRetries: 0,

      // 由 runStep 处理流中的错误，避免默认日志输出原始异常。
      onError: () => undefined,

      providerOptions: {
        deepseek: {
          thinking: { type: 'disabled' },
        } satisfies DeepSeekLanguageModelChatOptions,
      },
    }),

    executeTool: call => executePackageTool(cwd, call),
  }

  return createAgentRuntime(catalog, async (input, control) => {
    const result = await runAgent({
      ...control,
      ...actions,
      ...input,
      maxSteps,
    })

    return {
      ...result,
      modelId: model.modelId,
      instructions,
      toolNames: Object.keys(packageTools),
    }
  })
}
