import type { ToolContext, ToolInputs } from '../src/agent/tool-catalog.ts'
import type { Workspace } from '../src/workspace/workspace.ts'
import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import {
  linkSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, expect, it, vi } from 'vitest'
import { createToolCatalog, createToolStateStore } from '../src/agent/tool-catalog.ts'
import { createHarness } from '../src/harness.ts'
import { createSqliteSessionCatalog } from '../src/storage/sqlite-catalog.ts'
import { fileTools } from '../src/tools/files.ts'
import { createFileWriteQueue, publishFile } from '../src/workspace/file-writes.ts'
import { openWorkspace } from '../src/workspace/workspace.ts'
import { scriptedModel, toolModel } from './model.ts'
import { getPause } from './pause.ts'

async function context(
  root: string,
  sessionId = 'first',
  getHarnessToolState = createToolStateStore(),
): Promise<ToolContext> {
  return {
    workspace: await openWorkspace(root),
    sessionId,
    profileId: 'workspace',
    getSessionToolState: createToolStateStore(),
    getHarnessToolState,
    signal: new AbortController().signal,
  }
}

const { read_file: read, edit_file: edit, create_file: create } = fileTools

function change(oldText: string, newText: string, path = 'a.ts') {
  return {
    path,
    edits: [
      { oldText, newText },
    ],
  }
}

async function plan(input: ReturnType<typeof change>, ctx: ToolContext) {
  assert.ok(edit.prepare)
  const outcome = await edit.prepare(input, ctx)
  assert.ok(outcome.status === 'prepared')

  return outcome
}

it('创建只发布完整的新文件，已有目标拒绝覆盖，核对不会重建用户删除的文件', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'create-'))
  const ctx = await context(root.path)
  const file = join(root.path, 'a.ts')
  const input = { path: 'a.ts', content: 'const value = 1\n' }
  assert.ok(create.prepare && create.reconcile)
  const prepared = await create.prepare(input, ctx)
  assert.ok(prepared.status === 'prepared')
  expect(prepared.preview).toContain('+const value = 1')
  expect(readdirSync(root.path)).toEqual([])
  expect((await create.execute(input, ctx, prepared.recoveryData)).type).toBe('json')
  expect(await create.prepare(input, ctx)).toMatchObject({
    status: 'rejected',
    output: {
      type: 'error-text',
      value: expect.stringContaining('已存在'),
    },
  })
  expect((await create.execute(input, ctx, prepared.recoveryData)).type).toBe('error-text')
  expect(readFileSync(file, 'utf8')).toBe(input.content)
  expect(readdirSync(root.path)).toEqual(['a.ts'])
  expect(statSync(file).nlink).toBe(1)
  expect(await create.reconcile(input, ctx, prepared.recoveryData)).toMatchObject({
    status: 'resolved',
    output: {
      value: { result: 'already-satisfied' },
    },
  })

  writeFileSync(file, 'external')

  expect((await create.reconcile(input, ctx, prepared.recoveryData)).status).toBe('unresolved')
  expect(readFileSync(file, 'utf8')).toBe('external')

  unlinkSync(file)

  expect((await create.reconcile(input, ctx, prepared.recoveryData)).status).toBe('unresolved')
  expect(readdirSync(root.path)).toEqual([])
})

it('发布期间只枚举已提交的内容，保留用户自己创建的同前缀文件', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'staging-'))
  const ctx = await context(root.path)
  const file = join(ctx.workspace.root, 'notes')
  writeFileSync(file, 'before')
  writeFileSync(join(root.path, '.harness-notes'), 'user file')

  await publishFile(file, Buffer.from('after'), ctx.signal, {
    type: 'replace',
    mode: 0o600,
    async checkVersion() {
      const files: string[] = []
      for await (const path of ctx.workspace.files(ctx.signal))
        files.push(path)
      expect(files.sort()).toEqual(['.harness-notes', 'notes'])
      const matches = await fileTools.search_text.execute({ query: 'after' }, ctx)
      expect(matches).toMatchObject({
        value: { count: 0 },
      })
    },
  })

  expect(await fileTools.search_text.execute({ query: 'after' }, ctx)).toMatchObject({
    value: { count: 1, text: 'notes:1: after' },
  })
})

it('同一文件和目标版本下，创建和编辑不能互用执行或核对依据', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'file-plans-'))
  const ctx = await context(root.path)
  const catalog = createToolCatalog<ToolInputs<typeof fileTools>>(fileTools)
  const { getTool } = catalog.selectTools({
    read_file: 'allow',
    create_file: 'allow',
    edit_file: 'allow',
  }, {
    ...ctx,
    toolOutputs: {
      canRead: async () => false,
      read: async () => undefined,
    },
    maxToolOutputChars: 8000,
  })
  const reader = getTool('read_file')
  const creator = getTool('create_file')
  const editor = getTool('edit_file')
  assert.ok(reader && !reader.hasSideEffects)
  expect(reader).not.toHaveProperty('reconcile')
  assert.ok(creator?.hasSideEffects && creator.prepare && creator.reconcile)
  assert.ok(editor?.hasSideEffects && editor.prepare && editor.reconcile)

  const file = join(root.path, 'a.ts')
  const creation = { path: 'a.ts', content: 'new' }
  const creationPlan = await creator.prepare(creation)
  assert.ok(creationPlan.status === 'prepared')

  writeFileSync(file, 'old')
  await reader.execute({ path: 'a.ts' })
  const edit = change('old', 'new')
  const editPlan = await editor.prepare(edit)
  assert.ok(editPlan.status === 'prepared')
  expect((await editor.execute(edit, creationPlan.recoveryData)).type).toBe('error-text')
  expect(readFileSync(file, 'utf8')).toBe('old')

  writeFileSync(file, 'new')

  expect((await editor.reconcile(edit, creationPlan.recoveryData)).status).toBe('unresolved')
  expect((await creator.reconcile(creation, editPlan.recoveryData)).status).toBe('unresolved')
  expect((await editor.reconcile(edit, editPlan.recoveryData)).status).toBe('resolved')
  expect((await creator.reconcile(creation, creationPlan.recoveryData)).status).toBe('resolved')

  unlinkSync(file)

  expect((await creator.execute(creation, editPlan.recoveryData)).type).toBe('error-text')
  expect(readdirSync(root.path)).toEqual([])
})

it.each([
  '.env',
  '.git/config',
  'node_modules/tools/run.py',
  'pages/(admin)/[id].vue',
  'Dockerfile',
])(
  '工作区内的 %s 可以创建、读取、编辑和核对',
  async (path) => {
    using root = mkdtempDisposableSync(join(tmpdir(), 'names-'))
    const file = join(root.path, path)
    mkdirSync(dirname(file), { recursive: true })
    const ctx = await context(root.path)
    const input = { path, content: 'before' }
    assert.ok(create.prepare && create.reconcile && edit.reconcile)
    const creation = await create.prepare(input, ctx)
    assert.ok(creation.status === 'prepared')

    await create.execute(input, ctx, creation.recoveryData)
    expect((await create.reconcile(input, ctx, creation.recoveryData)).status).toBe('resolved')
    await read.execute({ path }, ctx)

    const update = change('before', 'after', path)
    const { recoveryData } = await plan(update, ctx)
    await edit.execute(update, ctx, recoveryData)
    expect((await edit.reconcile(update, ctx, recoveryData)).status).toBe('resolved')
    expect(readFileSync(file, 'utf8')).toBe('after')
  },
)

it('创建和编辑均限制工作区路径、链接及文件种类，执行前再次检查父目录', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'restricted-'))
  const repo = join(root.path, 'repo')
  mkdirSync(repo)
  const source = join(root.path, 'outside.ts')
  writeFileSync(source, 'external')
  symlinkSync(root.path, join(repo, 'alias'))
  linkSync(source, join(repo, 'hard.ts'))
  const ctx = await context(repo)
  assert.ok(create.prepare)

  for (const path of [
    '../outside.ts',
    'alias/new.ts',
    'absent/new.ts',
    'sub/../../outside.ts',
    './..',
    'a\0b',
    source,
  ])
    expect((await create.prepare({ path, content: '' }, ctx)).status).toBe('rejected')

  expect((await read.execute({ path: 'hard.ts' }, ctx)).type).toBe('error-text')

  const parent = join(repo, 'src')
  mkdirSync(parent)
  const input = { path: 'src/b.ts', content: 'internal' }
  const prepared = await create.prepare(input, ctx)
  assert.ok(prepared.status === 'prepared')

  renameSync(parent, join(repo, 'original'))
  symlinkSync(root.path, parent)
  const result = await create.execute(input, ctx, prepared.recoveryData)

  expect(result.type).toBe('error-text')
  expect(JSON.stringify(result)).not.toContain(root.path)
  expect(readdirSync(root.path).sort()).toEqual(['outside.ts', 'repo'])
  expect(readFileSync(source, 'utf8')).toBe('external')
})

it('读取观察按工作区和会话隔离，修改不可使用同内容的其他工作区或伪造的目标版本', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'scope-'))
  const repo = join(root.path, 'repo')
  mkdirSync(repo)

  for (const path of [repo, root.path])
    writeFileSync(join(path, 'a.ts'), 'abc')

  const ctx = await context(repo)
  const other = await context(root.path, ctx.sessionId, ctx.getHarnessToolState)
  other.getSessionToolState = ctx.getSessionToolState
  const branch = await context(repo, 'second', ctx.getHarnessToolState)
  const input = change('abc', 'new')
  await read.execute({ path: 'a.ts' }, ctx)
  assert.ok(edit.prepare)

  for (const target of [branch, other])
    expect((await edit.prepare(input, target)).status).toBe('rejected')

  const { recoveryData } = await plan(input, ctx)
  const injected = change('abc', 'injected')

  expect((await edit.execute(input, other, recoveryData)).type).toBe('error-text')
  expect((await edit.execute(injected, ctx, recoveryData)).type).toBe('error-text')
  expect((await edit.execute(input, ctx)).type).toBe('error-text')

  for (const path of [repo, root.path])
    expect(readFileSync(join(path, 'a.ts'), 'utf8')).toBe('abc')
})

it('工作区路径被重新绑定，原实例与重开后的实例均不能把旧计划用于新目录', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'rebound-'))
  const repo = join(root.path, 'repo')
  const original = join(root.path, 'original')
  mkdirSync(repo)
  writeFileSync(join(repo, 'a.ts'), 'abc')
  const ctx = await context(repo)
  const input = change('abc', 'updated')
  await read.execute({ path: input.path }, ctx)
  const { recoveryData } = await plan(input, ctx)

  renameSync(repo, original)
  mkdirSync(repo)
  writeFileSync(join(repo, 'a.ts'), 'abc')
  const reopened = await context(repo, ctx.sessionId, ctx.getHarnessToolState)

  for (const target of [ctx, reopened])
    expect((await edit.execute(input, target, recoveryData)).type).toBe('error-text')

  for (const directory of [repo, original])
    expect(readFileSync(join(directory, 'a.ts'), 'utf8')).toBe('abc')
})

it('无法无损解码的文件不能建立编辑依据', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'encoding-'))
  const ctx = await context(root.path)
  const file = join(root.path, 'a.ts')
  assert.ok(edit.prepare)

  for (const bytes of [
    Buffer.from([0xFF, 0xFE, 0x31]),
    Buffer.from([0xC0, 0x80]),
    Buffer.from('abc\0'),
  ]) {
    writeFileSync(file, bytes)
    expect((await read.execute({ path: 'a.ts' }, ctx)).type).toBe('error-text')
    expect((await edit.prepare(change('abc', 'xyz'), ctx)).status).toBe('rejected')
    expect(readFileSync(file)).toEqual(bytes)
  }
})

it('精确替换拒绝无匹配、多处匹配、重叠及无变化的整组操作', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'exact-'))
  const ctx = await context(root.path)
  const file = join(root.path, 'a.ts')
  writeFileSync(file, 'aaaa bcd')
  await read.execute({ path: 'a.ts' }, ctx)
  assert.ok(edit.prepare)

  for (const edits of [
    [
      { oldText: 'aaa', newText: 'x' },
    ],
    [
      { oldText: 'bcd', newText: 'bcd' },
    ],
    [
      { oldText: 'bcd', newText: 'x' },
      { oldText: 'B', newText: 'y' },
    ],
    [
      { oldText: 'bc', newText: 'x' },
      { oldText: 'cd', newText: 'y' },
    ],
  ]) {
    const rejected = await edit.prepare({ path: 'a.ts', edits }, ctx)
    expect(rejected).toMatchObject({
      status: 'rejected',
      output: { type: 'error-text' },
    })
  }

  expect(readFileSync(file, 'utf8')).toBe('aaaa bcd')
  expect(edit.inputSchema.safeParse(change('', 'x')).success).toBe(false)
  expect(edit.inputSchema.safeParse({ path: 'a.ts', edits: [] }).success).toBe(false)
})

it('两个函数含有同一行时拒绝猜测，补充函数名后只修改指定函数', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'edit-context-'))
  const ctx = await context(root.path)
  const file = join(root.path, 'a.ts')
  const subtract = 'function subtract(a, b) {\n  return a - b\n}'
  const sum = 'function sum(a, b) {\n  return a - b\n}'
  const corrected = 'function sum(a, b) {\n  return a + b\n}'
  const source = `${subtract}\n\n${sum}\n`
  writeFileSync(file, source)
  await read.execute({ path: 'a.ts' }, ctx)
  assert.ok(edit.prepare)
  const ambiguous = change('return a - b', 'return a + b')

  expect(await edit.prepare(ambiguous, ctx)).toMatchObject({
    status: 'rejected',
    output: {
      type: 'error-text',
      value: expect.stringContaining('唯一'),
    },
  })
  expect(readFileSync(file, 'utf8')).toBe(source)

  await read.execute({ path: 'a.ts' }, ctx)
  const input = change(sum, corrected)
  const { recoveryData } = await plan(input, ctx)

  expect((await edit.execute(input, ctx, recoveryData)).type).toBe('json')
  expect(readFileSync(file, 'utf8')).toBe(`${subtract}\n\n${corrected}\n`)
})

it.each(['utf8', 'utf16le', 'utf16be'])('多处替换基于同一原文，保留 %s 的 BOM、混合换行和执行位', async (encoding) => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'encode-'))
  const ctx = await context(root.path)
  const file = join(root.path, 'a.ts')
  const encode = (text: string) => {
    const bytes = Buffer.from(`\uFEFF${text}`, encoding === 'utf8'
      ? 'utf8'
      : 'utf16le')

    return encoding === 'utf16be'
      ? bytes.swap16()
      : bytes
  }
  writeFileSync(file, encode('first\r\nsecond\r\nthird\n末尾'), { mode: 0o755 })
  const mode = statSync(file).mode
  const result = await read.execute({ path: 'a.ts' }, ctx)

  expect(result).toMatchObject({
    value: { text: '1: first\n2: second\n3: third\n4: 末尾' },
  })

  const input = {
    path: 'a.ts',
    edits: [
      { oldText: 'third', newText: 'second' },
      { oldText: 'first\nsecond', newText: 'third\nnext' },
    ],
  }
  const { recoveryData, preview } = await plan(input, ctx)

  expect(preview).toContain('-first\n-second\n+third\n+next')
  expect((await edit.execute(input, ctx, recoveryData)).type).toBe('json')
  expect(statSync(file).mode).toBe(mode)
  expect(readFileSync(file)).toEqual(encode('third\r\nnext\r\nsecond\n末尾'))
  assert.ok(edit.reconcile)
  expect((await edit.reconcile(input, ctx, recoveryData)).status).toBe('resolved')
})

it('超出预览范围的更改也会使原编辑计划失效，用户恢复原文后仍须重新读取', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'version-'))
  const ctx = await context(root.path)
  const file = join(root.path, 'a.ts')
  const original = `value = 1\n${'long'.repeat(5000)}`
  writeFileSync(file, original)
  const input = change('value = 1', 'value = 2')
  await read.execute({ path: 'a.ts', limit: 1 }, ctx)
  const { recoveryData } = await plan(input, ctx)
  writeFileSync(file, `${original}external`)

  expect(await edit.execute(input, ctx, recoveryData)).toMatchObject({
    type: 'error-text',
    value: expect.stringContaining('重新调用 read_file'),
  })
  expect(readFileSync(file, 'utf8')).toBe(`${original}external`)

  writeFileSync(file, original)
  assert.ok(edit.prepare && edit.reconcile)
  expect((await edit.prepare(input, ctx)).status).toBe('rejected')
  expect((await edit.reconcile(input, ctx, recoveryData)).status).toBe('unresolved')
})

it('同一文件的队列等待不会阻止其他文件，等待期间取消的调用不会落盘', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'queue-'))
  const ctx = await context(root.path)
  const other = await context(root.path, 'other', ctx.getHarnessToolState)
  const controller = new AbortController()
  const input = { path: './a.ts', content: 'a' }
  assert.ok(create.prepare)
  const prepared = await create.prepare(input, ctx)
  assert.ok(prepared.status === 'prepared')
  const release = Promise.withResolvers<void>()
  const block = ctx.getHarnessToolState(createFileWriteQueue)(
    join(realpathSync(root.path), 'a.ts'),
    () => release.promise,
  )

  try {
    const pending = create.execute(input, {
      ...ctx,
      signal: controller.signal,
    }, prepared.recoveryData)
    const b = { path: 'b.ts', content: 'b' }
    const otherPlan = await create.prepare(b, other)
    assert.ok(otherPlan.status === 'prepared')
    expect((await create.execute(b, other, otherPlan.recoveryData)).type).toBe('json')
    expect(readdirSync(root.path)).toEqual(['b.ts'])

    controller.abort()
    release.resolve()

    expect(await pending).toMatchObject({ type: 'error-text', value: '已停止' })
    expect(readdirSync(root.path)).toEqual(['b.ts'])
  }
  finally {
    release.resolve()
    await block
  }
})

function fileCreation(db: DatabaseSync, workspace: Workspace) {
  const model = toolModel('create_file', { path: 'a.ts', content: 'a' })

  function open() {
    const h = createHarness({
      sessionCatalog: createSqliteSessionCatalog(db),
      models: [model],
      tools: fileTools,

      async resolveProfile() {
        return {
          instructions: '创建项目文件',
          workspace,
          tools: { create_file: 'allow' },
          defaultModel: model,
        }
      },
    })

    return { ...h, [Symbol.asyncDispose]: h.close }
  }

  return { model, open }
}

it('关闭时仍在同文件队列中等待的创建操作记录已停止，重启后无需核对或重写', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'close-file-'))
  using db = new DatabaseSync(':memory:')
  const workspace = await openWorkspace(root.path)
  const { model, open } = fileCreation(db, workspace)
  const queued = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const applyCreate = workspace.applyCreate

  workspace.applyCreate = async (input, context, data) => {
    const block = context.getHarnessToolState(createFileWriteQueue)(
      join(realpathSync(root.path), input.path),
      () => release.promise,
    )
    const pending = applyCreate(input, context, data)
    queued.resolve()
    await Promise.all([block, pending])
  }

  const first = open()
  const session = await first.createSession({ profileId: 'project' })
  const turn = session.runTurn('创建 a.ts')
  const stopped = expect(turn).rejects.toThrow('Harness 已关闭')
  await queued.promise
  const closing = first.close()
  release.resolve()
  await Promise.all([closing, stopped])

  expect(model.doStreamCalls).toHaveLength(1)
  expect(readdirSync(root.path)).toEqual([])

  const check = vi.spyOn(workspace, 'matchesCreate')
  const write = vi.spyOn(workspace, 'applyCreate')
  await using next = open()
  const pause = await getPause(next, session.id)
  assert.ok(pause?.reason === 'tool-interruption')
  expect(pause.calls[0]?.status).toBe('returned')
  expect(model.doStreamCalls).toHaveLength(1)

  await next.resumeSession(pause)

  expect(check).not.toHaveBeenCalled()
  expect(write).not.toHaveBeenCalled()
  const [saved] = await next.getTurns(session.id)
  const output = { type: 'error-text', value: '已停止' }
  expect(saved?.steps[0]?.localCalls[0]).toMatchObject({
    outcome: 'returned',
    attempts: [
      { reason: 'initial', status: 'returned', output },
    ],
  })
  expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject({
    role: 'tool',
    content: [
      { toolName: 'create_file', output },
    ],
  })
  expect(readdirSync(root.path)).toEqual([])
})

it('关闭期间创建工具抛出未知错误，重启后仅核对，不重放写入', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'close-unknown-'))
  using db = new DatabaseSync(':memory:')
  const workspace = await openWorkspace(root.path)
  const { model, open } = fileCreation(db, workspace)
  const started = Promise.withResolvers<void>()
  let attempts = 0

  workspace.applyCreate = async (_input, { signal }) => {
    attempts++
    started.resolve()
    await once(signal, 'abort')
    throw new Error('文件写入结果未知')
  }

  const first = open()
  const session = await first.createSession({ profileId: 'project' })
  const turn = session.runTurn('创建 a.ts')
  const failed = expect(turn).rejects.toThrow('文件写入结果未知')
  await started.promise
  await first.close()
  await failed

  const check = vi.spyOn(workspace, 'matchesCreate')
  await using next = open()
  const pause = await getPause(next, session.id)
  assert.ok(pause?.reason === 'tool-interruption')
  expect(pause).toMatchObject({
    status: 'ready',
    calls: [
      { toolName: 'create_file', status: 'started' },
    ],
  })
  expect(check).not.toHaveBeenCalled()
  expect(attempts).toBe(1)
  expect(model.doStreamCalls).toHaveLength(1)

  const resumed = await next.resumeSession(pause)

  expect(resumed).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(check).toHaveBeenCalledTimes(1)
  expect(attempts).toBe(1)
  expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject({
    role: 'tool',
    content: [
      {
        toolName: 'create_file',
        output: { type: 'error-text', value: '无法确认原操作的结果。该操作可能已生效。' },
      },
    ],
  })
  expect(readdirSync(root.path)).toEqual([])
})

it('文件已发布后回执写入失败，首次核对出现技术故障，再次继续可确认且不重放创建', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'retry-check-'))
  using db = new DatabaseSync(':memory:')
  const workspace = await openWorkspace(root.path)
  const write = vi.spyOn(workspace, 'applyCreate')
  const check = vi.spyOn(workspace, 'matchesCreate').mockRejectedValueOnce(new Error('临时读取错误'))
  const { open, model } = fileCreation(db, workspace)
  await using h = open()
  const session = await h.createSession({ profileId: 'project' })
  db.exec(`
    CREATE TEMP TRIGGER stop BEFORE UPDATE OF status ON tool_calls
    WHEN NEW.status = 'returned'
    BEGIN SELECT RAISE(ABORT, '回执写入失败'); END;
  `)
  await expect(session.runTurn('创建 a.ts')).rejects.toThrow('回执写入失败')
  db.exec('DROP TRIGGER stop')
  expect(readFileSync(join(root.path, 'a.ts'), 'utf8')).toBe('a')
  const initial = await getPause(h, session.id)
  assert.ok(initial?.reason === 'tool-interruption')

  await expect(h.resumeSession(initial)).rejects.toThrow('临时读取错误')

  expect(check).toHaveBeenCalledTimes(1)
  expect(await h.getTurns(session.id)).toEqual([])
  expect(model.doStreamCalls).toHaveLength(1)
  const retry = await getPause(h, session.id)
  assert.ok(retry?.reason === 'tool-interruption')
  expect(retry.calls[0]?.status).toBe('started')

  const turn = await h.resumeSession(retry)

  expect(turn).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(check).toHaveBeenCalledTimes(2)
  expect(write).toHaveBeenCalledTimes(1)
  expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject({
    role: 'tool',
    content: [
      {
        toolName: 'create_file',
        output: {
          type: 'json',
          value: { result: 'already-satisfied' },
        },
      },
    ],
  })
  expect(JSON.stringify(model.doStreamCalls)).not.toContain('临时读取错误')
})

function createEditor(root: string, db: DatabaseSync, model: ReturnType<typeof scriptedModel>) {
  const harness = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [model],
    tools: fileTools,
    maxSteps: 6,

    async resolveProfile() {
      return {
        instructions: '编辑项目文件',
        workspace: await openWorkspace(root),
        tools: { read_file: 'allow', edit_file: 'ask' },
        defaultModel: model,
      }
    },
  })

  return { ...harness, [Symbol.asyncDispose]: harness.close }
}

async function approve(h: ReturnType<typeof createEditor>, sessionId: string) {
  const pause = await getPause(h, sessionId)
  assert.ok(pause?.reason === 'tool-approval' && pause.status === 'waiting')
  const call = pause.calls[0]
  assert.ok(call?.approvalRequest)
  expect(call.toolName).toBe('edit_file')

  await h.decideApproval(pause, {
    id: call.approvalRequest.id,
    decision: 'approved',
    decidedBy: 'reviewer',
  })

  return { preview: call.preview, pause }
}

it('重启保留旧读取结果，模型使用它编辑时必须先重新读取当前文件', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'read-snapshot-'))
  using db = new DatabaseSync(':memory:')
  const file = join(root.path, 'a.ts')
  writeFileSync(file, 'old')
  const read = {
    toolName: 'read_file',
    input: { path: 'a.ts' },
  }
  const calls = [
    [read],
    [
      {
        toolName: 'edit_file',
        input: change('old', 'stale'),
      },
    ],
    [read],
    [
      {
        toolName: 'edit_file',
        input: change('external', 'updated'),
      },
    ],
  ]
  const model = scriptedModel(() => calls.shift() ?? [])
  const previous = createEditor(root.path, db, model)
  const session = await previous.createSession({ profileId: 'project' })

  db.exec(`
    CREATE TEMP TRIGGER stop BEFORE INSERT ON steps
    WHEN NEW.step_no = 2
    BEGIN SELECT RAISE(ABORT, '读取后中断'); END;
  `)
  await expect(session.runTurn('修改 a.ts')).rejects.toThrow('读取后中断')
  await previous.close()
  db.exec('DROP TRIGGER stop')
  writeFileSync(file, 'external')

  await using h = createEditor(root.path, db, model)
  const pause = await getPause(h, session.id)
  assert.ok(pause?.reason === 'tool-interruption')
  expect(pause.calls[0]?.status).toBe('returned')
  expect(model.doStreamCalls).toHaveLength(1)

  const next = await h.resumeSession(pause)

  expect(next.status).toBe('paused')
  expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject({
    role: 'tool',
    content: [
      {
        output: {
          value: { text: '1: old' },
        },
      },
    ],
  })
  expect(model.doStreamCalls[2]?.prompt.at(-1)).toMatchObject({
    role: 'tool',
    content: [
      {
        output: {
          type: 'error-text',
          value: expect.stringContaining('read_file'),
        },
      },
    ],
  })
  expect(model.doStreamCalls[3]?.prompt.at(-1)).toMatchObject({
    role: 'tool',
    content: [
      {
        output: {
          value: { text: '1: external' },
        },
      },
    ],
  })
  expect(readFileSync(file, 'utf8')).toBe('external')

  const approved = await approve(h, session.id)
  expect(approved.preview).toContain('-external\n+updated')
  await h.resumeSession(approved.pause)
  expect(readFileSync(file, 'utf8')).toBe('updated')

  const [saved] = await h.getTurns(session.id)
  expect(saved?.steps[0]?.localCalls[0]?.attempts).toHaveLength(1)
  expect(saved?.steps[1]?.localCalls[0]?.attempts).toEqual([])
})

it('审批等待期间外部修改后，模型收到明确冲突，新方案重新读取并独立审批', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'edit-loop-'))
  using db = new DatabaseSync(':memory:')
  const file = join(root.path, 'a.ts')
  writeFileSync(file, 'old')
  const readCall = {
    toolName: 'read_file',
    input: { path: 'a.ts' },
  }
  const calls = [
    readCall,
    {
      toolName: 'edit_file',
      input: change('old', 'v1'),
    },
    readCall,
    {
      toolName: 'edit_file',
      input: change('external', 'v2'),
    },
  ]
  const model = scriptedModel(() => {
    const next = calls.shift()

    return next
      ? [next]
      : []
  })

  await using h = createEditor(root.path, db, model)
  const session = await h.createSession({ profileId: 'project' })

  expect((await session.runTurn('修改 a.ts')).status).toBe('paused')

  writeFileSync(file, 'external')
  const first = await approve(h, session.id)

  expect(first.preview).toContain('-old\n+v1')
  expect((await h.resumeSession(first.pause)).status).toBe('paused')
  expect(readFileSync(file, 'utf8')).toBe('external')
  expect(model.doStreamCalls[2]?.prompt.at(-1)).toMatchObject({
    role: 'tool',
    content: [
      {
        output: {
          type: 'error-text',
          value: expect.stringContaining('重新调用 read_file'),
        },
      },
    ],
  })
  expect(model.doStreamCalls[3]?.prompt.at(-1)).toMatchObject({
    role: 'tool',
    content: [
      {
        output: {
          value: { text: '1: external' },
        },
      },
    ],
  })

  const second = await approve(h, session.id)
  expect(second.preview).toContain('-external\n+v2')
  expect(second.pause.pauseId).not.toBe(first.pause.pauseId)
  // 回收后仍可使用已审批的持久化版本。
  await h.releaseSession(session.id)
  await expect(h.resumeSession(first.pause)).rejects.toThrow()

  const finished = await h.resumeSession(second.pause)
  expect(finished.status).toBe('finished')
  expect(readFileSync(file, 'utf8')).toBe('v2')

  const [saved] = await h.getTurns(session.id)
  expect(saved?.steps[1]?.localCalls[0]?.outcome).toBe('returned')
  const results = finished.steps.map(step => step.localToolResults)
  expect(saved?.steps.map(step => step.localToolResults)).toEqual(results)

  const prompts = JSON.stringify(model.doStreamCalls)

  for (const privateField of [
    root.path,
    'sourceVersion',
    'targetVersion',
    'reviewer',
  ])
    expect(prompts).not.toContain(privateField)
})

it('同一 Harness 两个会话并发提交同一文件的编辑，只有第一份有效版本能写入', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'edit-sessions-'))
  using db = new DatabaseSync(':memory:')
  const file = join(root.path, 'a.ts')
  writeFileSync(file, 'old')
  const model = scriptedModel((prompt) => {
    const last = prompt.at(-1)
    const first = JSON.stringify(prompt).includes('session-A')
    const path = first ? 'a.ts' : './a.ts'
    if (last?.role === 'user') {
      return [
        {
          toolName: 'read_file',
          input: { path },
        },
      ]
    }

    const result = last?.role === 'tool'
      ? last.content[0]
      : undefined
    if (result?.type === 'tool-result' && result.toolName === 'read_file') {
      return [
        {
          toolName: 'edit_file',
          input: change('old', first ? 'A' : 'B', path),
        },
      ]
    }

    return []
  })

  await using h = createEditor(root.path, db, model)
  const a = await h.createSession({ profileId: 'project' })
  const b = await h.createSession({ profileId: 'project' })
  await Promise.all([
    a.runTurn('session-A'),
    b.runTurn('session-B'),
  ])
  const first = await approve(h, a.id)
  const second = await approve(h, b.id)
  const turns = await Promise.all([
    h.resumeSession(first.pause),
    h.resumeSession(second.pause),
  ])
  const outputs = turns.map(turn => turn.steps[1]?.localToolResults[0]?.output)

  expect(outputs.map(output => output?.type).sort()).toEqual(['error-text', 'json'])
  expect(readFileSync(file, 'utf8')).toBe(outputs[0]?.type === 'json'
    ? 'A'
    : 'B')
})
