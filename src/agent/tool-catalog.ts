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
  const registered: {
    [Name in keyof Inputs]: {
      declaration: ToolDeclaration<Inputs[Name]>
      local: LocalTool<Inputs[Name]>
    }
  } = Object.create(null)

  for (const name in tools) {
    if (!Object.hasOwn(tools, name))
      continue

    const { description, inputSchema, execute } = tools[name]
    registered[name] = {
      declaration: { description, inputSchema },
      local: { execute },
    }
  }

  function validateTools(names: (keyof Inputs & string)[]) {
    if (new Set(names).size !== names.length)
      throw new Error('Profile 重复声明了同一个工具')

    for (const name of names) {
      if (!name.trim() || !Object.hasOwn(registered, name))
        throw new Error('Profile 引用了未注册的工具')
    }
  }

  function selectTools<Name extends keyof Inputs & string>(names: Name[]) {
    validateTools(names)
    const modelTools: { [K in Name]: ToolDeclaration<Inputs[K]> } = Object.create(null)

    for (const name of names)
      modelTools[name] = registered[name].declaration

    function getTool<K extends Name>(name: K) {
      return Object.hasOwn(modelTools, name)
        ? registered[name].local
        : undefined
    }

    return { modelTools, getTool }
  }

  return { validateTools, selectTools }
}
