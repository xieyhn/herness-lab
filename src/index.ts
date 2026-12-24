import assert from 'node:assert/strict'
import { boot } from './boot.ts'
import { readPatches } from './compose.ts'
import { loadProfile } from './profile.ts'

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

    ctx.on('session/created', (session) => {
      console.log(
        '创建通知',
        session.id,
        sessions.get(session.id) === session,
        agents.get(session.id),
      )

      assert.throws(() => session.append({
        type: 'turn/start',
        data: { turn: 1 },
      }), /不可写/)
    })

    ctx.on('session/disposed', (session) => {
      console.log(
        '释放通知',
        session.id,
        agents.get(session.id),
        sessions.get(session.id),
      )
    })

    const cwd = process.cwd()

    const handle = await agents.create({
      sessionId: 'A',
      meta: { cwd },
    })

    const { session } = handle.agent

    console.log('Session Header', session.header)

    assert.equal(session.header.cwd, cwd)
    assert.equal(session.seq, 0)

    session.append({
      type: 'turn/start',
      data: { turn: 1 },
    })

    const snapshot = await session.readEvents()

    session.append({
      type: 'turn/end',
      data: {
        turn: 1,
        reason: 'completed',
      },
    })

    await handle.dispose()

    assert.equal(snapshot.length, 1)

    assert.equal(sessions.get('A'), undefined)

    assert.deepEqual(
      (await session.readEvents()).map(event => event.seq),
      [0, 1],
    )

    console.table(await session.readEvents())
  }
  finally {
    await ctx.fiber.dispose()
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
