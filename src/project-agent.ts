import { deepseek } from '@ai-sdk/deepseek'
import { generateText } from 'ai'
import { runAgent } from './agent/run.ts'
import { readDependencies, readDependenciesTool } from './tools/read-dependencies.ts'

export function runProjectAgent(prompt: string, cwd: string) {
  const model = deepseek('deepseek-flash')

  return runAgent({
    prompt,
    maxSteps: 3,

    generateStep: messages => generateText({
      model,
      instructions: `查询项目依赖时先调用工具。根据工具结果回答，读取失败时说明原因。`,
      messages,
      tools: {
        read_dependencies: readDependenciesTool,
      },
      providerOptions: {
        deepseek: {
          thinking: { type: 'disabled' },
        },
      },
      maxRetries: 0,
    }),

    executeTool: call => readDependencies(cwd, call.input),
  })
}
