import type { Context } from '@deepseek-ai/cordis'
import assert from 'node:assert/strict'
import { boot } from './boot.ts'
import { readPatches } from './compose.ts'
import { loadProfile } from './profile.ts'

async function verifyStartupCancellation(ctx: Context) {
  const sessionId = 'startup'

  const caller = new AbortController()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()

  const pending = ctx.agents.create({
    sessionId,
    signal: caller.signal,

    async setup() {
      entered.resolve()

      await release.promise
    },
  })

  await entered.promise

  caller.abort(new Error('取消启动'))

  try {
    await assert.rejects(pending, /取消启动/)

    assert.equal(ctx.agents.get(sessionId), undefined)
    assert.equal(ctx.sessions.get(sessionId), undefined)
  }
  finally {
    release.resolve()
  }

  const retry = new AbortController()

  let creationSignal: AbortSignal | undefined

  ctx.on('agent/created', ({ signal }) => {
    creationSignal = signal

    return undefined
  })

  const handle = await ctx.agents.resume({
    resumeSessionId: sessionId,
    signal: retry.signal,
  })

  retry.abort()

  assert.equal(creationSignal?.aborted, false)
  assert.equal(ctx.agents.get(sessionId), handle.agent)

  await handle.dispose()
}

async function main() {
  const patches = loadProfile('web').layers.flatMap(
    layer => readPatches(layer.patchPath),
  )

  const ctx = await boot(patches)

  try {
    await verifyStartupCancellation(ctx)

    console.log('Agent 启动取消验证通过')
  }
  finally {
    await ctx.fiber.dispose()
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
