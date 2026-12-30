import type { Profile } from '../src/harness.ts'
import type { ProjectWorkspace } from '../src/workspace.ts'
import { Buffer } from 'node:buffer'
import { linkSync, mkdirSync, mkdtempDisposableSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, expect, it } from 'vitest'
import { createHarness } from '../src/harness.ts'
import { createSqliteSessionCatalog } from '../src/storage/sqlite-catalog.ts'
import { fileTools } from '../src/tools/files.ts'
import { openWorkspace } from '../src/workspace.ts'
import { scriptedModel } from './model.ts'

async function context(root: string) {
  return {
    resource: await openWorkspace(root),
    sessionId: 'session',
    profileId: 'project',
    signal: new AbortController().signal,
  }
}

it('按相对路径匹配 glob，按字面量查找，行号从 1 开始', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'source-'))
  mkdirSync(join(root.path, 'src'))
  writeFileSync(join(root.path, 'src/a.ts'), 'axb\r\na.b\r\nend')
  writeFileSync(join(root.path, 'README.md'), '说明')
  const ctx = await context(root.path)

  expect(await fileTools.find_files.execute({ pattern: '**/*.ts' }, ctx)).toEqual({
    type: 'json',
    value: { text: 'src/a.ts', count: 1, clipped: false },
  })
  expect(await fileTools.search_text.execute({ query: 'a.b' }, ctx)).toEqual({
    type: 'json',
    value: { text: 'src/a.ts:2: a.b', count: 1, clipped: false },
  })
  expect(await fileTools.search_text.execute({ query: 'A.B' }, ctx)).toEqual({
    type: 'json',
    value: { text: '', count: 0, clipped: false },
  })
  expect(await fileTools.read_file.execute({ path: 'src/a.ts', startLine: 2, limit: 1 }, ctx)).toEqual({
    type: 'json',
    value: { text: '2: a.b', count: 1, clipped: false },
  })
})

it('查找、搜索与直接读取共享工作区访问规则', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'restricted-'))
  const base = join(root.path, 'repo')
  mkdirSync(join(base, 'node_modules'), { recursive: true })
  const outside = join(root.path, 'private.ts')
  writeFileSync(outside, 'HIDDEN')
  writeFileSync(join(base, '.env'), 'HIDDEN')
  writeFileSync(join(base, 'node_modules/a.ts'), 'HIDDEN')
  writeFileSync(join(base, 'ok.ts'), 'visible')
  symlinkSync(outside, join(base, 'alias.ts'))
  symlinkSync('.env', join(base, 'secret.ts'))
  symlinkSync(root.path, join(base, 'parent'))
  linkSync(outside, join(base, 'hard.ts'))
  const ctx = await context(base)

  expect(await fileTools.find_files.execute({ pattern: '**/*' }, ctx)).toMatchObject({
    value: { text: 'ok.ts', count: 1 },
  })
  expect(await fileTools.search_text.execute({ query: 'HIDDEN' }, ctx)).toMatchObject({
    value: { text: '', count: 0 },
  })

  for (const path of [
    outside,
    '../private.ts',
    'missing.ts',
    '.env',
    'alias.ts',
    'secret.ts',
    'hard.ts',
    'parent/private.ts',
    'node_modules/a.ts',
  ]) {
    const output = await fileTools.read_file.execute({ path }, ctx)
    expect(output.type).toBe('error-text')
    expect(JSON.stringify(output)).not.toContain(root.path)
  }

  expect(await fileTools.read_file.execute({ path: 'ok.ts' }, ctx)).toMatchObject({
    value: { text: '1: visible' },
  })
})

it('按请求的行数停止读取，限制回传文本并响应取消', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'limit-'))
  writeFileSync(join(root.path, 'a.ts'), `first\n${'长'.repeat(7000)}`)
  const ctx = await context(root.path)

  expect(await fileTools.read_file.execute({ path: 'a.ts', limit: 1 }, ctx)).toMatchObject({
    value: { text: '1: first', clipped: false },
  })
  const output = await fileTools.read_file.execute({ path: 'a.ts' }, ctx)
  assert.ok(output.type === 'json')
  const value = output.value
  assert.ok(value && typeof value === 'object' && 'text' in value && typeof value.text === 'string')
  expect(value).toMatchObject({ clipped: true })
  expect(Buffer.byteLength(value.text)).toBeLessThanOrEqual(16 * 1024)
  expect(value.text).not.toContain('�')
  expect(fileTools.read_file.inputSchema.safeParse({ path: 'a.ts', limit: 201 }).success).toBe(false)

  const stopped = {
    ...ctx,
    signal: AbortSignal.abort(),
  }
  expect(await fileTools.search_text.execute({ query: 'first' }, stopped)).toEqual({
    type: 'error-text',
    value: '已停止',
  })
})

it('模型收到读取拒绝后在同一轮改查可用文件，历史只保留实际返回的内容', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'recover-'))
  using db = new DatabaseSync(':memory:')
  writeFileSync(join(root.path, '.env'), 'PRIVATE_MARKER')
  writeFileSync(join(root.path, 'main.ts'), 'export const answer = 42')
  const resource = await openWorkspace(root.path)
  const model = scriptedModel((prompt) => {
    const last = prompt.at(-1)
    if (last?.role === 'user') {
      return [
        {
          toolName: 'read_file',
          input: { path: '.env' },
        },
      ]
    }

    const result = last?.role === 'tool'
      ? last.content[0]
      : undefined
    if (result?.type === 'tool-result' && result.output.type === 'error-text') {
      return [
        {
          toolName: 'read_file',
          input: { path: 'main.ts' },
        },
      ]
    }

    return []
  })

  const h = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [model],
    tools: fileTools,
    async resolveProfile(): Promise<Profile<'read_file', ProjectWorkspace>> {
      return {
        resource,
        instructions: '查项目',
        tools: ['read_file'],
        defaultModel: model,
      }
    },
  })

  try {
    const session = await h.createSession({ profileId: 'project' })
    const turn = await session.runTurn('查项目')
    expect(turn.reason).toBe('stop')
    const [saved] = await h.getTurns(session.id)
    assert.ok(saved)
    expect(saved.steps.map(step => step.localCalls.map(call => call.outcome))).toEqual([
      ['returned'],
      ['returned'],
      [],
    ])
    expect(saved.steps[0]?.outputMessages.at(-1)).toMatchObject({
      role: 'tool',
      content: [
        {
          output: { type: 'error-text' },
        },
      ],
    })
    for (const record of [model.doStreamCalls, saved]) {
      const json = JSON.stringify(record)
      expect(json).toContain('export const answer = 42')
      expect(json).not.toContain('PRIVATE_MARKER')
      expect(json).not.toContain(root.path)
    }
  }
  finally {
    await h.close()
  }
})
