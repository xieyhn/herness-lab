import type { ToolDefinition } from './types.ts'
import z from 'zod'

const inputSchema = z.strictObject({
  resultSeq: z.int().nonnegative(),
  offset: z.int().nonnegative(),
})

export const readToolResult: ToolDefinition = {
  parallelSafe: true,

  schema: {
    name: 'read_tool_result',
    description: '读取当前会话的长工具结果。沿用 resultSeq，把上一页的 nextOffset 作为 offset。nextOffset 为 null 时已读完。',
    parameters: z.toJSONSchema(inputSchema, { io: 'input' }),
  },

  async execute(input, context) {
    const { resultSeq, offset } = inputSchema.parse(input)

    return context.readResultPage(resultSeq, offset)
  },
}
