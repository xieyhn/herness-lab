import type { Agent } from '../agent/types.ts'
import { createInterface } from 'node:readline'
import { buildModelContext } from '../agent/model-context.ts'

const { stdin, stdout, stderr } = process

async function showHistory(agent: Agent) {
  const history = await agent.session.readEvents()
  const { messages } = buildModelContext(history)

  if (!messages.length)
    stdout.write(`还没有对话。\n`)

  for (const message of messages) {
    const role = message.role === 'user'
      ? '你'
      : '助手'
    const text = message.content.map(block => block.text).join('')
    stdout.write(`${role} -> ${text}\n`)
  }
}

function bindOutput(agent: Agent) {
  let stepTokens: number | undefined

  agent.ctx.on('agent/assistant-stream', ({ text }) => {
    stdout.write(text)
  })

  agent.ctx.on('agent/error', ({ error }) => {
    const message = error instanceof Error
      ? error.message
      : '模型请求失败'

    stderr.write(`${message}\n`)
  })

  agent.ctx.on('session/event', (_, event) => {
    switch (event.type) {
      case 'step/start':
        stepTokens = undefined
        stdout.write('助手 > ')
        break

      case 'assistant/message':
        stepTokens = event.data.usage?.totalTokens
        break

      case 'request/failed': {
        const { failure } = event.data

        if ('usage' in failure)
          stepTokens = failure.usage.totalTokens

        break
      }

      case 'step/end':
        stdout.write(`\n[Tokens ${stepTokens ?? '未知'}]\n`)
        break

      case 'turn/end':
        stdout.write(`[第 ${event.data.turn} 轮 · ${event.data.reason}]\n`)
        break
    }
  })
}

export async function runTerminalChat(agent: Agent) {
  bindOutput(agent)

  const terminal = createInterface({ input: stdin, output: stdout, prompt: '你 > ' })

  terminal.on('SIGINT', () => {
    if (agent.status === 'running')
      agent.stopGeneration()
    else
      terminal.close()
  })

  try {
    stdout.write('生成时按 Ctrl+C 停止，/history 查看历史，/exit 退出。\n')

    terminal.prompt()

    for await (const line of terminal) {
      const text = line.trim()

      if (text === '/exit')
        break

      if (text === '/history') {
        await showHistory(agent)
      }
      else if (text) {
        agent.send(text)
        await agent.whenIdle()
      }

      terminal.prompt()
    }
  }
  finally {
    terminal.close()
  }
}
