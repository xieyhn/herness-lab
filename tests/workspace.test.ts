import type { ToolContext, ToolOutput } from '../src/agent/tool-catalog.ts'
import { Buffer } from 'node:buffer'
import { linkSync, mkdirSync, mkdtempDisposableSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, expect, it } from 'vitest'
import z from 'zod'
import { createToolStateStore } from '../src/agent/tool-catalog.ts'
import { createHarness } from '../src/harness.ts'
import { createSqliteSessionCatalog } from '../src/storage/sqlite-catalog.ts'
import { fileTools } from '../src/tools/files.ts'
import { FileUnavailableError } from '../src/workspace/errors.ts'
import { openWorkspace } from '../src/workspace/workspace.ts'
import { scriptedModel } from './model.ts'

async function context(root: string): Promise<ToolContext> {
  return {
    workspace: await openWorkspace(root),
    getHarnessToolState: createToolStateStore(),
    getSessionToolState: createToolStateStore(),
    sessionId: 'session',
    profileId: 'project',
    signal: new AbortController().signal,
  }
}

function expectRows(output: ToolOutput, expected: string[]): void {
  assert.ok(output.type === 'json')
  const { count, text } = z.object({
    count: z.number(),
    text: z.string(),
  }).parse(output.value)

  expect(count).toBe(expected.length)
  const rows = text === ''
    ? []
    : text.split('\n')
  expect(rows.sort()).toEqual(expected.toSorted())
}

it('同一目录重开时保留规范路径和工作区标识，另一目录使用不同标识', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'workspace-'))
  const project = join(root.path, 'repo')
  mkdirSync(project)
  const workspace = await openWorkspace(project)
  const reopened = await openWorkspace(realpathSync(project))
  const other = await openWorkspace(root.path)

  expect(workspace.root).toBe(realpathSync(project))
  expect(reopened.id).toBe(workspace.id)
  expect(other.id).not.toBe(workspace.id)
})

it('按相对路径匹配 glob，按字面量查找，行号从 1 开始', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'source-'))
  mkdirSync(join(root.path, 'src'))
  writeFileSync(join(root.path, 'src/a.ts'), 'axb\r\na.b\r\nend')
  writeFileSync(join(root.path, 'README.md'), '说明')
  const ctx = await context(root.path)

  expect(await fileTools.find_files.execute({ pattern: '**/*.ts' }, ctx)).toEqual({
    type: 'json',
    value: { text: 'src/a.ts', count: 1 },
  })
  expect(await fileTools.search_text.execute({ query: 'a.b' }, ctx)).toEqual({
    type: 'json',
    value: { text: 'src/a.ts:2: a.b', count: 1 },
  })
  expect(await fileTools.search_text.execute({ query: 'A.B' }, ctx)).toEqual({
    type: 'json',
    value: { text: '', count: 0 },
  })
  expect(await fileTools.read_file.execute({ path: 'src/a.ts', startLine: 2, limit: 1 }, ctx)).toEqual({
    type: 'json',
    value: { text: '2: a.b', count: 1 },
  })
})

it('查找、搜索和读取均包含隐藏文件、依赖目录和任意扩展名的文本', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'filenames-'))
  const paths = [
    '.env',
    '.git/config',
    '.github/workflows/test.yml',
    'Dockerfile',
    'node_modules/example/index.js',
    'pages/(admin)/[id].vue',
  ]
  for (const path of paths) {
    const file = join(root.path, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, 'test-marker')
  }
  const ctx = await context(root.path)
  const pageQuery = fileTools.find_files.inputSchema.parse({ pattern: 'pages/(admin)/*.vue' })

  expectRows(await fileTools.find_files.execute({ pattern: '**/*' }, ctx), paths)
  expectRows(await fileTools.find_files.execute(pageQuery, ctx), ['pages/(admin)/[id].vue'])
  expectRows(
    await fileTools.search_text.execute({ query: 'test-marker' }, ctx),
    paths.map(path => `${path}:1: test-marker`),
  )
  for (const path of paths)
    expectRows(await fileTools.read_file.execute({ path }, ctx), ['1: test-marker'])
})

it('查找、搜索和读取限定在工作区内的普通文件，不跟随链接', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'restricted-'))
  const base = join(root.path, 'repo')
  mkdirSync(base)
  const outside = join(root.path, 'private.ts')
  writeFileSync(outside, 'HIDDEN')
  writeFileSync(join(base, 'ok.ts'), 'visible')
  symlinkSync(outside, join(base, 'alias.ts'))
  symlinkSync('ok.ts', join(base, 'internal.ts'))
  symlinkSync(root.path, join(base, 'parent'))
  linkSync(outside, join(base, 'hard.ts'))
  const ctx = await context(base)

  expectRows(await fileTools.find_files.execute({ pattern: '**/*' }, ctx), ['ok.ts'])
  expectRows(await fileTools.search_text.execute({ query: 'HIDDEN' }, ctx), [])

  for (const path of [
    outside,
    join(base, 'ok.ts'),
    '../private.ts',
    'missing.ts',
    'alias.ts',
    'internal.ts',
    'hard.ts',
    'parent/private.ts',
  ]) {
    const output = await fileTools.read_file.execute({ path }, ctx)
    expect(output.type).toBe('error-text')
    expect(JSON.stringify(output)).not.toContain(root.path)
  }

  expect(await fileTools.read_file.execute({ path: 'ok.ts' }, ctx)).toMatchObject({
    value: { text: '1: visible' },
  })
})

it.skipIf(process.platform === 'win32')('pOSIX 文件名中的冒号不会使搜索中断', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'posix-'))
  const path = 'a:notes'
  writeFileSync(join(root.path, path), 'marker')
  const ctx = await context(root.path)

  expectRows(await fileTools.find_files.execute({ pattern: '*' }, ctx), [path])
  expectRows(await fileTools.search_text.execute({ query: 'marker' }, ctx), ['a:notes:1: marker'])
  expectRows(await fileTools.read_file.execute({ path }, ctx), ['1: marker'])
})

it('搜索期间根目录被替换，不能读到新目录的同名文件', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'search-replaced-'))
  const project = join(root.path, 'project')
  function createProject(text: string): void {
    mkdirSync(project)
    writeFileSync(join(project, 'a'), text)
    writeFileSync(join(project, 'b'), text)
  }

  createProject('原目录')
  const ctx = await context(project)
  const files = ctx.workspace.textFiles(ctx.signal)
  expect(await files.next()).toMatchObject({
    value: { text: '原目录' },
  })

  renameSync(project, join(root.path, 'original'))
  createProject('新目录')
  await expect(files.next()).rejects.toBeInstanceOf(FileUnavailableError)
})

it('查找和搜索最多进入 8 层子目录', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'depth-'))
  const path = 'dir/'.repeat(8)
  mkdirSync(join(root.path, path, 'deeper'), { recursive: true })
  writeFileSync(join(root.path, path, 'first'), 'marker')
  writeFileSync(join(root.path, path, 'deeper/second'), 'marker')
  const ctx = await context(root.path)

  expectRows(await fileTools.find_files.execute({ pattern: '**/*' }, ctx), [`${path}first`])
  expectRows(await fileTools.search_text.execute({ query: 'marker' }, ctx), [`${path}first:1: marker`])
})

it('二进制与无效编码文件可查找，读取明确报错，搜索跳过整份文件', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'binary-'))
  writeFileSync(join(root.path, 'binary.txt'), 'marker\n\0')
  writeFileSync(join(root.path, 'invalid'), Buffer.from([0xFF, 0xFE, 0x61]))
  writeFileSync(join(root.path, 'text.bin'), 'marker')
  const ctx = await context(root.path)

  expectRows(await fileTools.find_files.execute({ pattern: '**/*' }, ctx), [
    'binary.txt',
    'invalid',
    'text.bin',
  ])
  expectRows(await fileTools.search_text.execute({ query: 'marker' }, ctx), ['text.bin:1: marker'])
  for (const path of ['binary.txt', 'invalid']) {
    expect(await fileTools.read_file.execute({ path }, ctx)).toMatchObject({
      type: 'error-text',
      value: expect.stringMatching(/编码|文本|UTF/u),
    })
  }
})

it('读取和搜索按相同的编码与换行规则处理带 BOM 的文本', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'encoding-'))
  const text = '\uFEFF目标一\r\n第二行\r目标三\n'
  writeFileSync(join(root.path, 'utf8'), text)
  writeFileSync(join(root.path, 'utf16le'), Buffer.from(text, 'utf16le'))
  writeFileSync(join(root.path, 'utf16be'), Buffer.from(text, 'utf16le').swap16())
  const ctx = await context(root.path)
  const paths = ['utf8', 'utf16le', 'utf16be']

  expectRows(
    await fileTools.search_text.execute({ query: '目标' }, ctx),
    paths.flatMap(path => [`${path}:1: 目标一`, `${path}:3: 目标三`]),
  )
  for (const path of paths)
    expectRows(await fileTools.read_file.execute({ path }, ctx), ['1: 目标一', '2: 第二行', '3: 目标三'])
})

it('搜索命中不会建立编辑版本，显式读取后才可准备修改', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'search-edit-'))
  const path = 'main.py'
  writeFileSync(join(root.path, path), 'count = 1')
  const ctx = await context(root.path)
  const input = {
    path,
    edits: [
      { oldText: '1', newText: '2' },
    ],
  }
  assert.ok(fileTools.edit_file.prepare)

  expectRows(await fileTools.search_text.execute({ query: 'count' }, ctx), ['main.py:1: count = 1'])
  expect(await fileTools.edit_file.prepare(input, ctx)).toMatchObject({
    status: 'rejected',
    output: {
      type: 'error-text',
      value: expect.stringContaining('read_file'),
    },
  })

  await fileTools.read_file.execute({ path }, ctx)
  expect((await fileTools.edit_file.prepare(input, ctx)).status).toBe('prepared')
})

it('查找文件保留所有匹配路径，数量和返回的路径列表一致', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'paths-'))
  const paths = Array.from({ length: 120 }, (_, index) => `${'文件'.repeat(25)}-${index}.ts`)
  for (const path of paths)
    writeFileSync(join(root.path, path), '')

  const ctx = await context(root.path)
  expectRows(await fileTools.find_files.execute({ pattern: '*.ts' }, ctx), paths)
})

it('读取和搜索完整保留请求范围内的长行，仍遵守行数限制', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'limit-'))
  const longLine = '长'.repeat(7000)
  writeFileSync(join(root.path, 'a.ts'), `first\n${longLine}\n${'长\n'.repeat(50)}`)
  const ctx = await context(root.path)

  expect(await fileTools.read_file.execute({ path: 'a.ts', startLine: 2, limit: 2 }, ctx)).toEqual({
    type: 'json',
    value: { text: `2: ${longLine}\n3: 长`, count: 2 },
  })
  expect(fileTools.read_file.inputSchema.safeParse({ path: 'a.ts', limit: 201 }).success).toBe(false)

  const matches = [
    `a.ts:2: ${longLine}`,
    ...Array.from({ length: 49 }, (_, index) => `a.ts:${index + 3}: 长`),
  ]
  expect(await fileTools.search_text.execute({ query: '长' }, ctx)).toEqual({
    type: 'json',
    value: {
      text: matches.join('\n'),
      count: 50,
    },
  })
})

it('已取消的搜索不返回匹配内容', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'cancel-'))
  writeFileSync(join(root.path, 'a.ts'), 'first')
  const stopped = {
    ...await context(root.path),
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
  const project = join(root.path, 'repo')
  mkdirSync(project)
  writeFileSync(join(root.path, 'outside.txt'), 'PRIVATE_MARKER')
  writeFileSync(join(project, 'main.ts'), 'export const answer = 42')
  const workspace = await openWorkspace(project)
  const model = scriptedModel((prompt) => {
    const last = prompt.at(-1)
    if (last?.role === 'user') {
      return [
        {
          toolName: 'read_file',
          input: { path: '../outside.txt' },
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
    async resolveProfile() {
      return {
        workspace,
        instructions: '查项目',
        tools: { read_file: 'allow' },
        defaultModel: model,
      }
    },
  })

  try {
    const session = await h.createSession({ profileId: 'project' })
    const turn = await session.runTurn('查项目')
    expect(turn).toMatchObject({ status: 'finished', reason: 'stop' })
    const [saved] = await h.getTurns(session.id)
    assert.ok(saved)
    expect(saved.steps.map(step => step.localCalls.map(call => call.outcome))).toEqual([
      ['returned'],
      ['returned'],
      [],
    ])
    expect(saved.steps[0]?.localToolResults).toMatchObject([
      {
        output: { type: 'error-text' },
      },
    ])
    for (const record of [model.doStreamCalls, saved]) {
      const json = JSON.stringify(record)
      expect(json).toContain('export const answer = 42')
      expect(json).not.toContain('PRIVATE_MARKER')
      expect(json).not.toContain(root.path)
      expect(json).not.toContain(workspace.id)
    }
  }
  finally {
    await h.close()
  }
})
