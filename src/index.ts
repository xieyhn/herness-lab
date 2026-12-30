import type { Profile } from './harness.ts'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import z from 'zod'
import { createHarness } from './harness.ts'
import { flash, pro } from './models.ts'
import { createSqliteSessionCatalog } from './storage/sqlite-catalog.ts'
import { createPackageTools } from './tools/package-json.ts'

async function main() {
  using db = new DatabaseSync(':memory:')
  const tools = createPackageTools(process.cwd())
  const profiles = new Map<string, Profile<keyof typeof tools>>()
  const profileId = 'review'

  profiles.set(profileId, {
    instructions: '你是项目审查助手。',
    tools: [],
    defaultModel: flash,
  })

  const harness = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [flash, pro],
    tools,
    maxSteps: 2,
    async resolveProfile(id) {
      const profile = profiles.get(id)
      if (!profile)
        throw new Error('Profile 不可用')
      return profile
    },
  })

  try {
    const session = await harness.createSession({ profileId })

    // 更新同一份 Profile，已选的 Flash 仍在可用范围内。
    profiles.set(profileId, {
      instructions: '先调用一次 read_package_manager，成功后原样输出 packageManager 字段的值，保留 @ 和版本号。查询失败时说明失败，不要猜测。',
      tools: ['read_package_manager'],
      defaultModel: pro,
      additionalModels: [flash],
    })

    const turn = await session.runTurn('请核实当前项目在 package.json 中声明的包管理器及版本。', {
      signal: AbortSignal.timeout(60_000),
    })
    const [saved] = await harness.getTurns(session.id)
    assert.ok(saved)

    console.log('本轮 Profile', session.profileId)
    console.log('本轮模型', saved.model.modelId)
    console.log('模型回答', turn.text)
    console.table(saved.steps.map(step => ({
      step: step.stepNo,
      reason: step.interruption ?? step.finishReason,
      httpStatus: step.httpStatus,
      tools: step.localCalls.map(call => `${call.toolName} / ${call.outcome}`).join(', '),
      input: step.usage?.inputTokens,
      output: step.usage?.outputTokens,
      total: step.usage?.totalTokens,
    })))

    assert.equal(saved.model.modelId, flash.modelId)
    assert.deepEqual(saved.toolNames, ['read_package_manager'])
    assert.equal(turn.reason, 'stop')

    const calls = saved.steps.flatMap(step => step.localCalls)
    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.toolName, 'read_package_manager')
    assert.equal(calls[0]?.outcome, 'returned')

    const message = saved.steps[0]?.outputMessages.at(-1)
    assert.ok(message?.role === 'tool')
    const part = message.content[0]
    assert.ok(part?.type === 'tool-result' && part.output.type === 'json')
    const { packageManager } = z.object({
      packageManager: z.string().min(1),
    }).parse(part.output.value)
    assert.ok(turn.text.includes(packageManager))

    const branch = await harness.forkSession(session.id, saved.id)
    assert.equal(branch.profileId, profileId)
    await harness.releaseSession(branch.id)
    const reopened = await harness.openSession(branch.id)
    assert.equal(reopened.profileId, profileId)

    profiles.delete(profileId)
    await assert.rejects(reopened.runTurn('继续核对。'), /Profile 不可用/)
    assert.deepEqual(await harness.getTurns(reopened.id), [saved])

    console.log('真实模型工具调用与 Profile 归属验收通过')
  }
  finally {
    await harness.close()
  }
}

main().catch((error: unknown) => {
  const kind = error instanceof Error
    ? error.name
    : 'UnknownError'
  console.error('验收失败', kind)
  process.exitCode = 1
})
