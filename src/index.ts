import assert from 'node:assert/strict'
import { boot } from './boot.ts'
import { readPatches } from './compose.ts'
import { loadProfile } from './profile.ts'
import { advanceTurnBoundary, initialTurnBoundary } from './turn-boundary.ts'

async function main() {
  const patches = loadProfile('web').layers.flatMap(
    layer => readPatches(layer.patchPath),
  )

  const ctx = await boot(patches)

  try {
    const agents = ctx.get('agents')
    const sessions = ctx.get('sessions')

    if (!agents || !sessions)
      throw new Error('Agent 或 Session 服务不可用')

    const cwd = process.cwd()

    const handle = await agents.create({
      sessionId: 'A',
      meta: { cwd },
    })

    const { session } = handle.agent

    assert.equal(session.header.cwd, cwd)
    assert.equal(session.seq, 0)

    let boundary = initialTurnBoundary

    ctx.on('session/event', (source, event) => {
      if (source === session)
        boundary = advanceTurnBoundary(boundary, event)
    })

    const turn = boundary.lastTurn + 1
    const firstStep = { turn, step: 1 }

    session.append({
      type: 'turn/start',
      data: { turn },
    })

    session.append({
      type: 'step/start',
      data: firstStep,
    })

    const boundaryBeforeMessages = boundary

    session.append({
      type: 'user/message',
      data: { content: '你好' },
    })

    session.append({
      type: 'assistant/message',
      data: { content: '你好！' },
    })

    assert.equal(boundary, boundaryBeforeMessages)

    session.append({
      type: 'step/end',
      data: firstStep,
    })

    assert.deepEqual(boundary, {
      lastTurn: 1,
      openTurnStartSeq: 0,
      lastStepStartSeq: 1,
      lastStepBoundary: {
        kind: 'end',
        seq: 4,
      },
    })

    session.append({
      type: 'turn/end',
      data: {
        turn,
        reason: 'completed',
      },
    })

    assert.equal(boundary.openTurnStartSeq, null)
    assert.equal(boundary.lastTurn, 1)

    console.log('第一轮结束', boundary)
    console.log('下一轮编号', boundary.lastTurn + 1)

    const events = await session.readEvents()

    const replayedBoundary = events.reduce(
      advanceTurnBoundary,
      initialTurnBoundary,
    )

    assert.deepEqual(replayedBoundary, boundary)

    console.log('历史回放得到的状态', replayedBoundary)

    await handle.dispose()
  }
  finally {
    await ctx.fiber.dispose()
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
