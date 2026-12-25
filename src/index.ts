import type { Context } from '@deepseek-ai/cordis'
import type { AgentSetup } from './plugins/agent.ts'
import assert from 'node:assert/strict'
import { boot } from './boot.ts'
import { readPatches } from './compose.ts'
import { loadProfile } from './profile.ts'

async function verifyAgentSetup(ctx: Context) {
  const sessionId = 'setup'
  const selection = { provider: 'lab', model: 'chat' }
  const enabledModels = new Set([selection.model])
  const events: string[] = []

  const setupModel: AgentSetup = async (agentCtx, agent) => {
    assert.equal(ctx.sessions.get(sessionId), agent.session)
    assert.equal(ctx.agents.get(sessionId), undefined)

    await agentCtx.plugin((pluginCtx) => {
      pluginCtx.on('agent/created', ({ agent: created }) => {
        assert.equal(ctx.agents.get(sessionId), created)

        events.push(`created:${created.model.current()?.model}`)

        return undefined
      })

      pluginCtx.effect(() => () => {
        events.push('cleanup')
      })
    })

    return {
      commit() {
        assert.equal(ctx.agents.get(sessionId), undefined)

        if (!enabledModels.has(selection.model))
          throw new Error('模型已停用')

        agent.model.select(selection)

        return undefined
      },
    }
  }

  const handle = await ctx.agents.create({
    sessionId,
    setup: setupModel,
  })

  await handle.dispose()

  await assert.rejects(
    ctx.agents.resume({
      resumeSessionId: sessionId,

      async setup(agentCtx, agent) {
        assert.deepEqual(agent.model.current(), selection)

        const prepared = await setupModel(agentCtx, agent)

        enabledModels.delete(selection.model)

        return prepared
      },
    }),
    /模型已停用/,
  )

  assert.deepEqual(events, [
    'created:chat',
    'cleanup',
    'cleanup',
  ])

  assert.equal(ctx.agents.get(sessionId), undefined)
  assert.equal(ctx.sessions.get(sessionId), undefined)
}

async function main() {
  const patches = loadProfile('web').layers.flatMap(
    layer => readPatches(layer.patchPath),
  )

  const ctx = await boot(patches)

  try {
    await verifyAgentSetup(ctx)

    console.log('Agent setup 与 commit 验证通过')
  }
  finally {
    await ctx.fiber.dispose()
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
