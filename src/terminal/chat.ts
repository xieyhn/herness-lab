import type { Agent } from '../agent/types.ts'
import type { AssistantBlock } from '../message/types.ts'
import type SessionController from '../plugins/session-controller.ts'
import { createInterface } from 'node:readline'

const { stdin, stdout, stderr } = process

async function showHistory(agent: Agent) {
  const history = await agent.session.readEvents()
  let hasText = false

  for (const event of history) {
    if (event.type !== 'user/message' && event.type !== 'assistant/message')
      continue

    if (event.type === 'user/message' && event.data.source.kind !== 'user')
      continue

    const blocks: readonly AssistantBlock[] = event.data.content
    const text = blocks
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join('')

    if (!text.trim())
      continue

    const role = event.type === 'user/message'
      ? '你'
      : '助手'

    stdout.write(`${role} -> ${text}\n`)
    hasText = true
  }

  if (!hasText)
    stdout.write('还没有对话。\n')
}

function handleModelCommand(
  agent: Agent,
  controller: SessionController,
  model: string,
) {
  if (!model) {
    const { current, models } = controller.getModelOptions(agent)

    stdout.write(`当前模型 ${current.provider}/${current.model}\n`)
    stdout.write(`可选模型 ${models.join('、')}\n`)

    return
  }

  const selected = controller.selectModel(agent, model)

  stdout.write(selected
    ? `当前会话已选择 ${selected.model}\n`
    : '没有这个模型，请用 /model 查看可选模型。\n')
}

function bindOutput(agent: Agent) {
  let stepTokens: number | undefined
  let stepRequestSeq: number | undefined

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
      case 'turn/start':
        stdout.write(`[第 ${event.data.turn} 轮 · 最多 ${event.data.maxStepsPerTurn} 步]\n`)
        break

      case 'step/start':
        stepTokens = undefined
        stepRequestSeq = undefined
        break

      case 'request/prepared':
        stepRequestSeq = event.seq

        stdout.write(
          `[第 ${event.data.step} 步 · ${event.data.config.model}] 助手 > `,
        )

        break
      case 'assistant/message':
        stepTokens = event.data.usage?.totalTokens
        break

      case 'tool/call':
        stdout.write(`\n[调用 ${event.data.call.name} · ${event.data.call.id}]\n`)
        break

      case 'tool/result': {
        const { toolCallId, outcome } = event.data.result

        stdout.write(`[结果 ${toolCallId} · ${outcome.ok ? '成功' : outcome.error}]\n`)
        break
      }

      case 'request/failed': {
        const { failure } = event.data

        if (event.data.requestSeq === stepRequestSeq && 'usage' in failure)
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

export async function runTerminalChat(
  agent: Agent,
  controller: SessionController,
) {
  bindOutput(agent)

  const terminal = createInterface({ input: stdin, output: stdout, prompt: '你 > ' })

  terminal.on('SIGINT', () => {
    if (agent.status === 'running')
      agent.stopGeneration()
    else
      terminal.close()
  })

  try {
    stdout.write(
      '生成时按 Ctrl+C 停止，/history 查看历史，/model 查看模型，/model 模型名 切换，/rename 新标题 改名，/exit 退出。\n',
    )

    terminal.prompt()

    for await (const line of terminal) {
      const text = line.trim()

      if (text === '/exit')
        break

      if (text === '/history') {
        await showHistory(agent)
      }
      else if (text === '/rename' || text.startsWith('/rename ')) {
        const title = controller.rename(
          agent,
          text.slice('/rename'.length),
        )

        const message = title
          ? `已改名为「${title}」`
          : '请输入标题。'

        stdout.write(`${message}\n`)
      }
      else if (text === '/model' || text.startsWith('/model ')) {
        handleModelCommand(
          agent,
          controller,
          text.slice('/model'.length).trim(),
        )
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
