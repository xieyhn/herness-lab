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
    description: { description, inputSchema },

    async execute(input: unknown): Promise<ToolOutput> {
      const result = inputSchema.safeParse(input)

      if (!result.success)
        return { type: 'error-text', value: '工具参数无效' }

      return execute(result.data)
    },
  }
}

export type ToolCatalog = Record<string, ReturnType<typeof defineTool>>

export function resolveTools(catalog: ToolCatalog, names: string[]) {
  return new Map(
    names.map((name) => {
      const tool = catalog[name]

      if (!Object.hasOwn(catalog, name) || !tool)
        throw new Error(`工具「${name}」不可用`)

      return [name, tool] as const
    }),
  )
}

type ToolInvocation = Pick<ToolCallPart, 'toolName' | 'input'>

export function selectTools(catalog: ToolCatalog, names: string[]) {
  const selected = resolveTools(catalog, names)

  const modelTools = Object.fromEntries(
    Array.from(selected, ([name, tool]) => [name, tool.description] as const),
  )

  async function executeTool({ toolName, input }: ToolInvocation): Promise<ToolOutput> {
    const tool = selected.get(toolName)

    if (!tool || catalog[toolName] !== tool)
      return { type: 'error-text', value: '该工具不可用或已变更' }

    return tool.execute(input)
  }

  return { modelTools, executeTool }
}
