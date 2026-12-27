import type { JSONType } from 'zod'

export interface ToolSchema {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface ToolDefinition {
  schema: ToolSchema
  parallelSafe?: boolean
  execute: (input: unknown, context: ToolExecutionContext) => Promise<JSONType>
}

export interface ToolResultPage extends Record<string, JSONType> {
  resultSeq: number
  offset: number
  nextOffset: number | null
  totalChars: number
  text: string
}

export interface ToolExecutionContext {
  readResultPage: (resultSeq: number, offset: number) => Promise<ToolResultPage>
}

export type ToolFilter = (name: string) => boolean

export interface StepTools {
  schemas: ToolSchema[]
  resolve: (name: string) => ToolDefinition | undefined
}
