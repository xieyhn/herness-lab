import type { JSONType } from 'zod'

export interface ToolSchema {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface ToolDefinition {
  schema: ToolSchema
  execute: (input: unknown) => Promise<JSONType>
}
