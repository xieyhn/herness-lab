import type { DeepSeekChatOptions } from '@ai-sdk/deepseek'
import { deepseek } from '@ai-sdk/deepseek'
import { generateText } from 'ai'
import { runAgent } from './agent/run.ts'
import { executePackageTool, packageTools } from './tools/package-json.ts'

export async function runProjectAgent(prompt: string, cwd: string, maxSteps = 3) {
  const model = deepseek('deepseek-flash')

  const instructions = '查询项目依赖和脚本时，分别调用对应工具。只根据结果回答，查询失败时说明哪一项无法确认。'

  const result = await runAgent({
    prompt,
    maxSteps,

    generate: messages => generateText({
      model,
      instructions,
      messages,
      tools: packageTools,
      providerOptions: {
        deepseek: {
          thinking: { type: 'disabled' },
        } satisfies DeepSeekChatOptions,
      },
      maxRetries: 0,
    }),

    executeTool: call => executePackageTool(cwd, call),
  })

  return {
    ...result,
    modelId: model.modelId,
    instructions,
    toolNames: Object.keys(packageTools),
  }
}
