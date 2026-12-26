import type { Agent } from './agent/types.ts'
import { buildModelContext } from './agent/model-context.ts'
import { bootProfile } from './bootstrap/boot.ts'

async function ask(agent: Agent, question: string) {
  const { session } = agent
  const startSeq = session.seq

  agent.send(question)
  await agent.whenIdle()

  const history = await session.readEvents()
  const turnEvents = history.filter(event => event.seq >= startSeq)

  const request = turnEvents.find(event => event.type === 'request/prepared')
  const reply = turnEvents.find(event => event.type === 'assistant/message')

  if (!request || !reply) {
    const failed = turnEvents.find(event => event.type === 'request/failed')

    if (failed)
      console.error(failed.data.failure)

    throw new Error(`会话 ${session.id} 本轮没有收到回答`)
  }

  const { messages } = buildModelContext(history, request.seq)

  console.log(`会话 ${session.id} · 第 ${request.data.turn} 轮`)

  console.table(messages.map(message => ({
    role: message.role,
    text: message.content.map(block => block.text).join(''),
  })))

  console.log('本轮回答', reply.data.text)
}

async function main() {
  const ctx = await bootProfile('web')

  try {
    const agentOptions = {
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      maxTokens: 96,
    }

    const question = '刚才的代号是什么？'

    const { agent: agentA } = await ctx.agents.create({
      sessionId: 'A',
      agentOptions,
    })

    await ask(agentA, '项目代号是青松-731。只回复“收到”，不要重复代号。')
    await ask(agentA, question)

    const { agent: agentB } = await ctx.agents.create({
      sessionId: 'B',
      agentOptions,
    })

    await ask(agentB, question)
  }
  finally {
    await ctx.fiber.dispose()
  }
}

main().catch((error) => {
  const message = error instanceof Error
    ? error.message
    : '会话运行失败'

  console.error(message)
  process.exitCode = 1
})
