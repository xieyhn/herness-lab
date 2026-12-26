import type { Context } from '@deepseek-ai/cordis'
import type { StepTools, ToolDefinition, ToolFilter } from '../tools/types.ts'
import { Service } from '@deepseek-ai/cordis'
import { frozenSnapshot } from '../shared/snapshot.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    tools: ToolsService
  }
}

export default class ToolsService extends Service {
  private toolsByName = new Map<string, ToolDefinition>()

  constructor(ctx: Context) {
    super(ctx, 'tools')
  }

  register(tool: ToolDefinition) {
    const { name } = tool.schema

    return this.ctx.effect(() => {
      if (this.toolsByName.has(name))
        throw new Error(`工具已注册 ${name}`)

      this.toolsByName.set(name, Object.freeze({
        schema: frozenSnapshot(tool.schema),
        parallelSafe: tool.parallelSafe === true,
        execute: tool.execute.bind(tool),
      }))

      return () => {
        this.toolsByName.delete(name)
      }
    }, `tools.register(${name})`)
  }

  captureForStep(isVisible: ToolFilter = () => true): StepTools {
    const declared = new Map<string, ToolDefinition>()

    for (const [name, tool] of this.toolsByName) {
      if (isVisible(name))
        declared.set(name, tool)
    }

    return {
      schemas: Array.from(declared.values(), tool => tool.schema),
      resolve: (name) => {
        const tool = declared.get(name)

        if (!tool || !isVisible(name) || this.toolsByName.get(name) !== tool)
          return undefined

        return tool
      },
    }
  }
}
