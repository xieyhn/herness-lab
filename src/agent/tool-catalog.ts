import type { StaticToolCall, ToolResultPart, ToolSet } from 'ai'
import type z from 'zod'

export type ToolOutput = ToolResultPart['output']

export type ToolExecutionMode = 'parallel' | 'exclusive'

export interface ToolContext<Resource> {
  sessionId: string
  profileId: string
  signal: AbortSignal
  resource: Resource
}

interface LocalTool<Input> {
  executionMode: ToolExecutionMode
  execute: (input: Input) => Promise<ToolOutput>
}

interface ToolDeclaration<Input> {
  description: string
  inputSchema: z.core.$ZodType<Input>
}

type ToolDefinition<Input, Resource> = ToolDeclaration<Input> & {
  executionMode?: ToolExecutionMode
  execute: (input: Input, context: ToolContext<Resource>) => Promise<ToolOutput>
}

export function defineTool<
  Schema extends z.core.$ZodType,
  Resource,
>(tool: {
  description: string
  inputSchema: Schema
  executionMode?: ToolExecutionMode
  execute: ToolDefinition<z.output<Schema>, Resource>['execute']
}) {
  return tool
}

export type ToolDefinitions<Inputs, Resource> = {
  [Name in keyof Inputs]: ToolDefinition<Inputs[Name], Resource>
}

export type GetTool<Tools extends ToolSet> = <Name extends keyof Tools & string>(
  name: Name,
) => LocalTool<StaticToolCall<Pick<Tools, Name>>['input']> | undefined

export function createToolCatalog<Inputs extends Record<string, unknown>, Resource>(
  tools: ToolDefinitions<Inputs, Resource>,
) {
  const registered: {
    [Name in keyof Inputs]: {
      executionMode: ToolExecutionMode
      declaration: ToolDeclaration<Inputs[Name]>
      execute: ToolDefinition<Inputs[Name], Resource>['execute']
    }
  } = Object.create(null)

  for (const name in tools) {
    if (!Object.hasOwn(tools, name))
      continue

    const { description, inputSchema, execute, executionMode = 'exclusive' } = tools[name]

    registered[name] = {
      executionMode,
      declaration: { description, inputSchema },
      execute,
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

  function selectTools<Name extends keyof Inputs & string>(
    names: Name[],
    context: ToolContext<Resource>,
  ) {
    validateTools(names)

    const modelTools: { [K in Name]: ToolDeclaration<Inputs[K]> } = Object.create(null)

    for (const name of names)
      modelTools[name] = registered[name].declaration

    function getTool<K extends Name>(name: K): LocalTool<Inputs[K]> | undefined {
      if (!Object.hasOwn(modelTools, name))
        return

      return {
        executionMode: registered[name].executionMode,
        execute: input => registered[name].execute(input, context),
      }
    }

    return { modelTools, getTool }
  }

  return { validateTools, selectTools }
}
