import type { ModelMessage, UserModelMessage } from 'ai'
import type { RunResult } from './run.ts'
import type { RunControl } from './step.ts'

type Turn<Result> = Result & {
  userMessage: UserModelMessage
}

export function createAgentSession<Result extends RunResult>(
  runTurn: (messages: ModelMessage[], options: Partial<RunControl>) => Promise<Result>,
) {
  const turns: Turn<Result>[] = []
  let running = false

  function buildHistory(): ModelMessage[] {
    return turns.flatMap((turn) => {
      const output = turn.steps.flatMap(step => step.outputMessages)

      return output.length
        ? [turn.userMessage, ...output]
        : []
    })
  }

  async function run(prompt: string, options: Partial<RunControl> = {}) {
    if (running)
      throw new Error(`当前会话正在执行上一轮任务`)

    running = true

    try {
      const userMessage: UserModelMessage = {
        role: 'user',
        content: prompt,
      }

      const messages = buildHistory()
      messages.push(userMessage)

      const result = await runTurn(messages, options)
      const turn = { ...result, userMessage }

      if (turn.steps.length > 0)
        turns.push(structuredClone(turn))

      return turn
    }
    finally {
      running = false
    }
  }

  function getTurns() {
    return structuredClone(turns)
  }

  return { run, getTurns }
}
