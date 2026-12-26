import type { JSONType } from 'zod'

export interface ToolSchema {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface ToolDefinition {
  schema: ToolSchema
  parallelSafe?: boolean
  execute: (input: unknown) => Promise<JSONType>
}

export type ToolFilter = (name: string) => boolean

export interface StepTools {
  schemas: ToolSchema[]
  resolve: (name: string) => ToolDefinition | undefined
}
