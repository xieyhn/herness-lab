import type { StaticToolCall, ToolResultPart, ToolSet } from 'ai'
import type z from 'zod'

export type ToolOutput = ToolResultPart['output']

interface LocalTool<Input> {
  execute: (input: Input) => Promise<ToolOutput>
}

interface ToolDeclaration<Input> {
  description: string
  inputSchema: z.ZodType<Input>
}

type ToolDefinition<Input> = ToolDeclaration<Input> & LocalTool<Input>

export function defineTool<Input>(tool: ToolDefinition<Input>) {
  return tool
}

export type ToolDefinitions<Inputs> = {
  [Name in keyof Inputs]: ToolDefinition<Inputs[Name]>
}

export type GetTool<Tools extends ToolSet> = <Name extends keyof Tools & string>(
  name: Name,
) => LocalTool<StaticToolCall<Pick<Tools, Name>>['input']> | undefined

export function createToolCatalog<Inputs extends Record<string, unknown>>(tools: ToolDefinitions<Inputs>) {
  const modelTools: { [Name in keyof Inputs]: ToolDeclaration<Inputs[Name]> } = Object.create(null)
  const registered: { [Name in keyof Inputs]?: LocalTool<Inputs[Name]> } = Object.create(null)

  for (const name in tools) {
    if (!Object.hasOwn(tools, name))
      continue

    const { description, inputSchema, execute } = tools[name]
    modelTools[name] = { description, inputSchema }
    registered[name] = { execute }
  }

  function getTool<Name extends keyof Inputs & string>(name: Name) {
    return registered[name]
  }

  return { modelTools, getTool }
}
