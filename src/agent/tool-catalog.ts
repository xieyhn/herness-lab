import type { ToolResultPart } from 'ai'
import type z from 'zod'
import type { BoundOutputQuery } from './output-queries.ts'
import type { ToolCallReconciliationOutcome } from './reconciliation.ts'
import type { TurnSnapshot } from './store.ts'
import type { ToolOutputReader } from './tool-output.ts'
import type { PolicyResult, ToolPolicies } from './tool-plan.ts'
import { createOutputQueries } from './output-queries.ts'
import { isOutputQuery, outputQueryNames } from './tool-output.ts'
import { normalizeDecision } from './tool-plan.ts'

export type ToolOutput = ToolResultPart['output']
export type RecoveryData = z.core.util.JSONType

export type ToolPreparation
  = { status: 'prepared', recoveryData: RecoveryData, preview?: string }
    | { status: 'rejected', output: ToolOutput }

export type ToolExecutionMode = 'parallel' | 'exclusive'

// 每个 Session 或 Harness 实例各自持有一个存储，同一工厂函数在该实例中只初始化一次。
export function createToolStateStore() {
  const states = new WeakMap<() => unknown, unknown>()

  return function getState<T>(create: () => T): T {
    if (!states.has(create))
      states.set(create, create())

    return states.get(create) as T
  }
}

interface SessionContext {
  sessionId: string
  profileId: string
  signal: AbortSignal
  getSessionToolState: ReturnType<typeof createToolStateStore>
}

export interface ToolSessionContext extends SessionContext {
  toolOutputs: ToolOutputReader
}

export interface ToolContext<Resource> extends SessionContext {
  resource: Resource
  getHarnessToolState: ReturnType<typeof createToolStateStore>
}

interface ToolBindings<Resource> extends ToolContext<Resource> {
  toolOutputs: ToolOutputReader
  maxToolOutputChars: number
}

interface ToolBinding {
  kind: 'host'
  decide: (input: unknown) => Promise<PolicyResult>
  executionMode: ToolExecutionMode
  maxToolOutputChars: number
}

interface BoundToolWithoutSideEffects extends ToolBinding {
  hasSideEffects: false
  execute: (input: unknown) => Promise<ToolOutput>
}

interface BoundToolWithSideEffects extends ToolBinding {
  hasSideEffects: true
  prepare?: (input: unknown) => Promise<ToolPreparation>
  execute: (input: unknown, recoveryData?: RecoveryData) => Promise<ToolOutput>
  reconcile?: (
    input: unknown,
    recoveryData?: RecoveryData,
  ) => Promise<ToolCallReconciliationOutcome>
}

type BoundTool = BoundToolWithoutSideEffects | BoundToolWithSideEffects | BoundOutputQuery

type ToolDeclaration<Input> = Declaration<z.core.$ZodType<Input>>

export type ToolInputs<Tools extends Record<string, { inputSchema: z.core.$ZodType }>> = {
  [K in keyof Tools]: z.output<Tools[K]['inputSchema']>
}

interface ToolWithoutSideEffects<Input, Resource> {
  hasSideEffects: false
  executionMode?: ToolExecutionMode
  execute: (input: Input, context: ToolContext<Resource>) => Promise<ToolOutput>
}

interface ToolWithSideEffects<Input, Resource> {
  hasSideEffects: true
  executionMode?: ToolExecutionMode

  // 准备阶段仅校验和生成可持久化的核对依据，不能提前提交业务变更。
  prepare?: (input: Input, context: ToolContext<Resource>) => Promise<ToolPreparation>

  execute: (
    input: Input,
    context: ToolContext<Resource>,
    recoveryData?: RecoveryData,
  ) => Promise<ToolOutput>

  // 核对只读且可重复。省略时，中断后将无法确认的结果记为 unresolved，不重放变更。
  reconcile?: (
    input: Input,
    context: ToolContext<Resource>,
    recoveryData?: RecoveryData,
  ) => Promise<ToolCallReconciliationOutcome>
}

interface Declaration<Schema> {
  description: string
  inputSchema: Schema
}

type ToolDefinition<Input, Resource> = ToolDeclaration<Input> & (
  ToolWithoutSideEffects<Input, Resource> | ToolWithSideEffects<Input, Resource>
)

export function defineTool<S extends z.core.$ZodType, R>(
  tool: Declaration<S> & ToolWithoutSideEffects<z.output<S>, R>,
): Declaration<S> & ToolWithoutSideEffects<z.output<S>, R>
export function defineTool<S extends z.core.$ZodType, R>(
  tool: Declaration<S> & ToolWithSideEffects<z.output<S>, R>,
): Declaration<S> & ToolWithSideEffects<z.output<S>, R>
export function defineTool<S extends z.core.$ZodType, R>(
  tool: Declaration<S> & (
    ToolWithoutSideEffects<z.output<S>, R> | ToolWithSideEffects<z.output<S>, R>
  ),
) {
  return tool
}

export type ToolDefinitions<Inputs, Resource> = {
  [Name in keyof Inputs]: ToolDefinition<Inputs[Name], Resource>
}

export type GetTool = (name: string) => BoundTool | undefined

export function createToolCatalog<Inputs extends Record<string, unknown>, Resource>(
  tools: ToolDefinitions<Inputs, Resource>,
) {
  const registered: {
    [Name in keyof Inputs]: {
      executionMode: ToolExecutionMode
      declaration: ToolDeclaration<Inputs[Name]>
      definition: ToolDefinition<Inputs[Name], Resource>
    }
  } = Object.create(null)

  // 内置查询由 Harness 独立装配，忽略宿主提供的同名定义和权限。
  for (const name in tools) {
    if (!Object.hasOwn(tools, name) || isOutputQuery(name))
      continue

    const { description, inputSchema, executionMode = 'exclusive' } = tools[name]

    registered[name] = {
      executionMode,
      declaration: { description, inputSchema },
      definition: { ...tools[name] },
    }
  }

  type Policies = ToolPolicies<Inputs, Resource>

  function resolveHostPolicies(policies: Policies): Policies {
    const rules: Policies = Object.create(null)
    for (const name in policies) {
      if (!Object.hasOwn(policies, name) || isOutputQuery(name))
        continue

      const rule = policies[name]
      if (!name.trim() || !Object.hasOwn(registered, name) || !rule)
        throw new Error('Profile 引用了未注册的工具或缺少权限规则')

      rules[name] = rule
    }
    return rules
  }

  function selectTools(
    policies: Policies,
    bindings: ToolBindings<Resource>,
    original?: TurnSnapshot['toolPolicies'],
  ) {
    // 宿主工具和权限回调只接收业务上下文。
    const { toolOutputs, maxToolOutputChars, ...context } = bindings
    const rules = resolveHostPolicies(policies)
    const toolPolicies: TurnSnapshot['toolPolicies'] = Object.create(null)
    const modelTools: Record<string, ToolDeclaration<unknown>> = Object.create(null)

    for (const name in rules) {
      if (original && !Object.hasOwn(original, name))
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

    const queries = createOutputQueries(toolOutputs, maxToolOutputChars)
    for (const name of outputQueryNames) {
      toolPolicies[name] = 'allow'
      modelTools[name] = queries[name].declaration
    }

    const getTool: GetTool = (name) => {
      if (isOutputQuery(name))
        return queries[name]
      if (!Object.hasOwn(modelTools, name))
        return

      const rule = rules[name]
      const tool = registered[name]
      if (!rule || !tool)
        return

      const binding: ToolBinding = {
        kind: 'host',
        executionMode: tool.executionMode,
        maxToolOutputChars,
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
      }

      const definition = tool.definition
      if (!definition.hasSideEffects) {
        return {
          ...binding,
          hasSideEffects: false,
          execute: input => definition.execute(input as Inputs[string], context),
        }
      }

      const bound: BoundToolWithSideEffects = {
        ...binding,
        hasSideEffects: true,
        execute: (input, data) => definition.execute(input as Inputs[string], context, data),
      }

      const prepare = definition.prepare
      if (prepare)
        bound.prepare = input => prepare(structuredClone(input) as Inputs[string], context)

      const reconcile = definition.reconcile
      if (reconcile)
        bound.reconcile = (input, data) => reconcile(input as Inputs[string], context, data)

      return bound
    }

    return { modelTools, getTool, toolPolicies }
  }

  return { resolveHostPolicies, selectTools }
}
