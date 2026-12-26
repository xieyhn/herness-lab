import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '../tools/types.ts'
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

      this.toolsByName.set(name, {
        schema: frozenSnapshot(tool.schema),
        parallelSafe: tool.parallelSafe === true,
        execute: input => tool.execute(input),
      })

      return () => {
        this.toolsByName.delete(name)
      }
    }, `tools.register(${name})`)
  }

  listSchemas() {
    return Array.from(this.toolsByName.values(), tool => tool.schema)
  }

  canRunInParallel(name: string) {
    return this.toolsByName.get(name)?.parallelSafe === true
  }

  async execute(name: string, input: unknown) {
    const tool = this.toolsByName.get(name)

    if (!tool)
      throw new Error(`未注册的工具 ${name}`)

    return tool.execute(input)
  }
}
