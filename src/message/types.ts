export interface TextBlock {
  readonly type: 'text'
  readonly text: string
}

export interface ModelMessage {
  readonly role: 'user' | 'assistant'
  readonly content: readonly TextBlock[]
}
