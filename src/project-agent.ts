import type { deepSeek, DeepSeekLanguageModelChatOptions } from '@ai-sdk/deepseek'
import type { StepActions } from './agent/step.ts'
import { streamText } from 'ai'
import { runAgent } from './agent/run.ts'
import { createAgentRuntime } from './agent/runtime.ts'
import { executePackageTool, packageTools } from './tools/package-json.ts'

interface ProjectAgentOptions {
  model: ReturnType<typeof deepSeek>
  cwd: string
  maxSteps?: number
}

export function createProjectAgent({ model, cwd, maxSteps = 3 }: ProjectAgentOptions) {
  const instructions = '查询项目依赖和脚本时，分别调用对应工具。只根据结果回答，查询失败时说明哪一项无法确认。'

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

  return createAgentRuntime(async (prompt, control) => {
    const result = await runAgent({
      ...control,
      ...actions,
      prompt,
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
