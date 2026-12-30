import type { ToolCallPart, ToolResultPart } from 'ai'
import type z from 'zod'

export type ToolOutput = ToolResultPart['output']

interface ToolDefinition<Input> {
  description: string
  inputSchema: z.ZodType<Input>
  execute: (input: Input) => Promise<ToolOutput>
}

export function defineTool<Input>({
  description,
  inputSchema,
  execute,
}: ToolDefinition<Input>) {
  return {
    declaration: { description, inputSchema },

    prepare(input: unknown) {
      const result = inputSchema.safeParse(input)

      if (!result.success)
        return

      return {
        input: result.data,
        execute: () => execute(result.data),
      }
    },
  }
}

export type ToolDefinitions = Record<string, ReturnType<typeof defineTool>>

type ToolInvocation = Pick<ToolCallPart, 'toolName' | 'input'>

export type AuthorizeTool = (call: ToolInvocation) => boolean

export function createToolCatalog(
  tools: ToolDefinitions,
  authorize: AuthorizeTool,
) {
  const registered = new Map(Object.entries(tools))

  const modelTools = Object.fromEntries(
    Array.from(registered, ([name, tool]) => [name, tool.declaration] as const),
  )

  function prepareTool({ input, toolName }: ToolInvocation) {
    const tool = registered.get(toolName)

    if (!tool)
      return { reason: '工具未注册' }

    const prepared = tool.prepare(input)

    if (!prepared)
      return { reason: '工具参数无效' }

    const canExecute = () => {
      try {
        return authorize({ toolName, input: prepared.input }) === true
      }
      catch {
        process.emitWarning('工具授权检查失败，本次调用已拒绝')
        return false
      }
    }

    return {
      canExecute,
      execute: prepared.execute,
    }
  }

  return { modelTools, prepareTool }
}

export type PrepareTool = ReturnType<typeof createToolCatalog>['prepareTool']
