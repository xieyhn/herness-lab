import type { Agent } from '../agent/types.ts'
import type { AssistantBlock } from '../message/types.ts'
import type SessionController from '../plugins/session-controller.ts'
import { createInterface } from 'node:readline'
import { showTrace } from './trace.ts'

const { stdin, stdout, stderr } = process

async function showHistory(agent: Agent) {
  const history = await agent.session.readEvents()
  let hasText = false

  for (const event of history) {
    if (event.type === 'turn/start')
      stdout.write(`[第 ${event.data.turn} 轮]\n`)

    if (
      event.type === 'session/end-seed'
      && event.data.inherited
      && event.seq === agent.session.header.inheritedEventCount
    ) {
      stdout.write('── 从这里开始是当前分支 ──\n')
    }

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

function handlePresetCommand(agent: Agent, id: string) {
  const presets = agent.ctx.agentPresets

  if (!id) {
    const { current, locked, ids } = presets.options(agent)

    stdout.write(
      `当前预设 ${current}（${locked ? '已锁定' : '可切换'}）\n`,
    )

    stdout.write(`预设列表 ${ids.join('、')}\n`)
    return
  }

  switch (presets.select(agent, id)) {
    case 'locked':
      stdout.write('当前会话的预设已锁定，请新建会话选择其他预设。\n')
      break

    case 'unknown':
      stdout.write('没有这个预设，请用 /preset 查看列表。\n')
      break

    case 'selected':
      stdout.write(`当前会话已选择 ${id}\n`)
      break
  }
}

async function handleForkCommand(
  agent: Agent,
  controller: SessionController,
  value: string,
) {
  const turn = value
    ? Number(value)
    : undefined

  if (turn !== undefined && (!Number.isSafeInteger(turn) || turn < 1)) {
    stdout.write('请输入正整数轮次，例如 /fork 1。\n')
    return
  }

  const child = await controller.fork(agent, turn)

  if (!child)
    stdout.write('找不到可以分支的已结束轮次。\n')

  return child
}

function bindOutput(agent: Agent) {
  let stepTokens: number | undefined
  let stepRequestSeq: number | undefined

  const offStream = agent.ctx.on('agent/assistant-stream', ({ text }) => {
    stdout.write(text)
  })

  const offError = agent.ctx.on('agent/error', ({ error }) => {
    const message = error instanceof Error
      ? error.message
      : '模型请求失败'

    stderr.write(`${message}\n`)
  })

  const offSession = agent.ctx.on('session/event', (_, event) => {
    switch (event.type) {
      case 'turn/start':
        stdout.write(`[第 ${event.data.turn} 轮 · 最多 ${event.data.maxStepsPerTurn} 步]\n`)
        break

      case 'step/start':
        stepTokens = undefined
        stepRequestSeq = undefined
        break

      case 'request/prepared': {
        stepRequestSeq = event.seq

        const { model, tools } = event.data.config

        stdout.write(
          `[第 ${event.data.step} 步 · ${model} · 工具 ${tools.length}] 助手 > `,
        )

        break
      }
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

      case 'request/retry-scheduled': {
        const { requestSeq, retry, delayMs, failure } = event.data

        if (requestSeq === stepRequestSeq) {
          const reason = failure.kind === 'request'
            ? `HTTP ${failure.status}`
            : failure.kind

          stdout.write(
            `\n[${reason} · ${delayMs} ms 后第 ${retry} 次重试]\n`,
          )
        }

        break
      }

      case 'request/retry-started':
        if (event.data.requestSeq === stepRequestSeq)
          stdout.write('助手 > ')

        break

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

  return () => {
    offStream()
    offError()
    offSession()
  }
}

export async function runTerminalChat(
  initialAgent: Agent,
  controller: SessionController,
) {
  let agent = initialAgent
  let unbindOutput = bindOutput(agent)

  const terminal = createInterface({ input: stdin, output: stdout, prompt: '你 > ' })

  terminal.on('SIGINT', () => {
    if (agent.status === 'running')
      agent.stopGeneration()
    else
      terminal.close()
  })

  try {
    stdout.write(
      '首轮前用 /preset 选择预设，/model 切换模型，/history 查看历史，/trace [轮次] 查看执行记录，/fork [轮次] 创建分支，/rename 改名，Ctrl+C 停止生成，/exit 退出。\n',
    )

    terminal.prompt()

    for await (const line of terminal) {
      const text = line.trim()

      if (text === '/exit')
        break

      if (text === '/history') {
        await showHistory(agent)
      }
      else if (text === '/trace' || text.startsWith('/trace ')) {
        await showTrace(agent, text.slice('/trace'.length).trim())
      }
      else if (text === '/fork' || text.startsWith('/fork ')) {
        const child = await handleForkCommand(
          agent,
          controller,
          text.slice('/fork'.length).trim(),
        )

        if (child) {
          unbindOutput()

          agent = child
          unbindOutput = bindOutput(agent)

          stdout.write(`已切换到分支 ${agent.sessionId}\n`)
        }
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
      else if (text === '/preset' || text.startsWith('/preset ')) {
        handlePresetCommand(agent, text.slice('/preset'.length).trim())
      }
      else if (text) {
        agent.send(text)
        await agent.whenIdle()
      }

      terminal.prompt()
    }
  }
  finally {
    unbindOutput()
    terminal.close()
  }
}
