import type { Context } from '@deepseek-ai/cordis'
import assert from 'node:assert/strict'
import { bootProfile } from './bootstrap/boot.ts'

async function verifyStartupCancellation(ctx: Context) {
  const sessionId = 'startup'

  const createRequest = new AbortController()
  const setupStarted = Promise.withResolvers<void>()
  const finishSetup = Promise.withResolvers<void>()

  const pendingCreation = ctx.agents.create({
    sessionId,
    signal: createRequest.signal,

    async setup() {
      setupStarted.resolve()
      await finishSetup.promise
    },
  })

  await setupStarted.promise
  createRequest.abort(new Error('取消启动'))

  try {
    await assert.rejects(pendingCreation, /取消启动/)
    assert.equal(ctx.agents.get(sessionId), undefined)
    assert.equal(ctx.sessions.get(sessionId), undefined)
  }
  finally {
    finishSetup.resolve()
  }

  const resumeRequest = new AbortController()
  let creationSignal: AbortSignal | undefined

  ctx.on('agent/created', ({ signal }) => {
    creationSignal = signal
    return undefined
  })

  const handle = await ctx.agents.resume({
    resumeSessionId: sessionId,
    signal: resumeRequest.signal,
  })

  try {
    resumeRequest.abort()
    assert.equal(creationSignal?.aborted, false)
    assert.equal(ctx.agents.get(sessionId), handle.agent)
  }
  finally {
    await handle.dispose()
  }
}

async function main() {
  const ctx = await bootProfile('web')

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
