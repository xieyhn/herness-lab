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

    let defaultModel = 'model-a'

    const handleA = await agents.create({
      sessionId: 'A',
      agentOptions: {
        provider: 'lab',

        get model() {
          return defaultModel
        },
      },
    })
    const handleB = await agents.create({ sessionId: 'B' })

    const modelA = handleA.agent.model

    const firstSelection = modelA.current()

    assert.deepEqual(firstSelection, {
      provider: 'lab',
      model: 'model-a',
    })

    assert.equal(handleB.agent.model.current(), undefined)

    defaultModel = 'model-b'

    const nextSelection = modelA.current()

    assert.deepEqual(nextSelection, {
      provider: 'lab',
      model: 'model-b',
    })

    assert.equal(firstSelection.model, 'model-a')

    assert.equal(handleA.agent.session.seq, 0)

    console.log('第一次读取', firstSelection)
    console.log('修改默认配置后', nextSelection)

    const sessionA = handleA.agent.session
    const sessionB = handleB.agent.session

    const turn = agents.turnBoundaryOf(sessionA).lastTurn + 1
    const firstStep = { turn, step: 1 }

    sessionA.append({
      type: 'turn/start',
      data: { turn },
    })

    sessionA.append({
      type: 'step/start',
      data: firstStep,
    })

    const boundaryBeforeMessages = agents.turnBoundaryOf(sessionA)

    assert.equal(agents.turnBoundaryOf(sessionB).lastTurn, 0)

    sessionA.append({
      type: 'user/message',
      data: { content: '你好' },
    })

    sessionA.append({
      type: 'assistant/message',
      data: { content: '你好！' },
    })

    sessionB.append({
      type: 'turn/start',
      data: { turn: 1 },
    })

    assert.equal(
      agents.turnBoundaryOf(sessionA),
      boundaryBeforeMessages,
    )

    sessionA.append({
      type: 'step/end',
      data: firstStep,
    })

    sessionA.append({
      type: 'turn/end',
      data: {
        turn,
        reason: 'completed',
      },
    })

    const boundaryA = agents.turnBoundaryOf(sessionA)
    const boundaryB = agents.turnBoundaryOf(sessionB)

    assert.equal(boundaryA.openTurnStartSeq, null)
    assert.equal(boundaryB.openTurnStartSeq, 0)

    console.log('A', boundaryA)
    console.log('B', boundaryB)

    for (const session of [sessionA, sessionB]) {
      const events = await session.readEvents()

      const replayedBoundary = events.reduce(
        advanceTurnBoundary,
        initialTurnBoundary,
      )

      assert.deepEqual(
        agents.turnBoundaryOf(session),
        replayedBoundary,
      )
    }

    sessionB.append({
      type: 'turn/end',
      data: {
        turn: 1,
        reason: 'aborted',
      },
    })

    await handleA.dispose()
    await handleB.dispose()
  }
  finally {
    await ctx.fiber.dispose()
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
