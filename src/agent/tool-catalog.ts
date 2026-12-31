import type { ToolResultPart } from 'ai'
import type z from 'zod'
import type { TurnSnapshot } from './store.ts'
import type { PolicyResult, ToolPolicies } from './tool-plan.ts'
import { normalizeDecision } from './tool-plan.ts'

export type ToolOutput = ToolResultPart['output']

export type ToolExecutionMode = 'parallel' | 'exclusive'

export interface ToolContext<Resource> {
  sessionId: string
  profileId: string
  signal: AbortSignal
  resource: Resource
}

interface LocalTool<Input> {
  decide: (input: Input) => Promise<PolicyResult>
  executionMode: ToolExecutionMode
  execute: (input: Input) => Promise<ToolOutput>
}

interface ToolDeclaration<Input> {
  description: string
  inputSchema: z.core.$ZodType<Input>
}

export type ToolInputs<Tools extends Record<string, { inputSchema: z.core.$ZodType }>> = {
  [K in keyof Tools]: z.output<Tools[K]['inputSchema']>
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

export type GetTool = (name: string) => LocalTool<unknown> | undefined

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

  type Policies = ToolPolicies<Inputs, Resource>

  function validateTools(policies: Policies) {
    for (const name of Object.keys(policies)) {
      if (!name.trim() || !Object.hasOwn(registered, name) || !policies[name])
        throw new Error('Profile 引用了未注册的工具或缺少权限规则')
    }
  }

  function selectTools(policies: Policies, context: ToolContext<Resource>, original?: TurnSnapshot['toolPolicies']) {
    validateTools(policies)

    const rules = { ...policies }
    const toolPolicies: TurnSnapshot['toolPolicies'] = Object.create(null)
    const modelTools: { [K in keyof Inputs]: ToolDeclaration<Inputs[K]> } = Object.create(null)

    for (const name in rules) {
      if (!Object.hasOwn(rules, name) || (original && !Object.hasOwn(original, name)))
        continue

      const rule = rules[name]
      if (typeof rule === 'function') {
        toolPolicies[name] = 'dynamic'
      }
      else if (rule) {
        rules[name] = normalizeDecision(rule)
        toolPolicies[name] = rules[name].action
      }

      modelTools[name] = registered[name].declaration
    }

    const getTool: GetTool = (name) => {
      if (!Object.hasOwn(modelTools, name))
        return

      const rule = rules[name]
      const tool = registered[name]
      if (!rule || !tool)
        return

      return {
        executionMode: tool.executionMode,

        async decide(input) {
          // 原轮次的固定限制在恢复后的新步骤中仍然生效。
          if (original?.[name] === 'deny')
            return 'deny'
          const current = typeof rule === 'function'
            ? await rule(structuredClone(input) as Inputs[string], context)
            : rule
          if (original?.[name] === 'ask' && normalizeDecision(current).action === 'allow')
            return 'ask'
          return current
        },

        execute: input => tool.execute(input as Inputs[string], context),
      }
    }

    return { modelTools, getTool, toolPolicies }
  }

  return { validateTools, selectTools }
}
