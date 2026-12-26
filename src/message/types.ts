export interface TextBlock {
  readonly type: 'text'
  readonly text: string
}

export interface ModelMessage {
  role: 'user' | 'assistant'
  content: readonly TextBlock[]
}
