import assert from 'node:assert/strict'
import { advanceModelSelection } from './agent-model.ts'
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

    const agentOptions = {
      provider: 'lab',

      get model() {
        return defaultModel
      },
    }

    const handleA = await agents.create({
      sessionId: 'A',
      agentOptions,
    })

    const handleB = await agents.create({
      sessionId: 'B',
      agentOptions,
    })

    const sessionA = handleA.agent.session
    const sessionB = handleB.agent.session

    const modelA = handleA.agent.model
    const modelB = handleB.agent.model

    const choice = {
      provider: 'lab',
      model: 'model-a',
    }

    assert.deepEqual(modelA.current(), choice)
    assert.equal(sessionA.seq, 0)

    modelA.select(choice)

    assert.equal(sessionA.seq, 1)

    modelA.select(choice)
    assert.equal(sessionA.seq, 1)

    defaultModel = 'model-b'

    assert.deepEqual(modelA.current(), choice)

    assert.equal(modelB.current()?.model, 'model-b')

    assert.equal(sessionB.seq, 0)

    const history = await sessionA.readEvents()

    assert.deepEqual(
      history.reduce(advanceModelSelection, null),
      choice,
    )

    console.log('A', modelA.current())
    console.log('B', modelB.current())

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
