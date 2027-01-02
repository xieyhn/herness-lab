import type { Turn } from '../src/agent/session.ts'
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, expect, it } from 'vitest'
import { IncompleteTurnError } from '../src/agent/store.ts'
import { createHarness } from '../src/harness.ts'
import { createSqliteSessionCatalog } from '../src/storage/sqlite-catalog.ts'
import { fileTools } from '../src/tools/files.ts'
import { openWorkspace } from '../src/workspace/workspace.ts'
import { toolModel } from './model.ts'
import { getPause } from './pause.ts'

function createProjects(root: string): Map<string, string> {
  const projects = new Map<string, string>()

  for (const id of ['a', 'b']) {
    const directory = join(root, id)
    mkdirSync(directory)
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: id }))
    projects.set(id, directory)
  }

  return projects
}

function projectHarness(
  db: DatabaseSync,
  projects: Map<string, string>,
  permission: 'allow' | 'ask' = 'allow',
) {
  const model = toolModel('read_file', { path: 'package.json' })
  const h = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [model],
    tools: fileTools,

    async resolveProfile(profileId) {
      const directory = projects.get(profileId)
      if (!directory)
        throw new Error('项目不可用')

      return {
        workspace: await openWorkspace(directory),
        instructions: '查项目',
        tools: { read_file: permission },
        defaultModel: model,
      }
    },
  })

  return { ...h, model, [Symbol.asyncDispose]: h.close }
}

function result(turn: Turn) {
  expect(turn).toMatchObject({ status: 'finished', reason: 'stop' })
  const part = turn.steps[0]?.localToolResults[0]
  assert.ok(part?.type === 'tool-result' && part.output.type === 'json')
  return part.output.value
}

it('并发会话读取各自项目中的同名文件，模型和历史只看到相对路径', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'projects-'))
  using db = new DatabaseSync(':memory:')
  await using h = projectHarness(db, createProjects(root.path))
  const a = await h.createSession({ profileId: 'a' })
  const b = await h.createSession({ profileId: 'b' })

  const turns = await Promise.all([
    a.runTurn('查项目'),
    b.runTurn('查项目'),
  ])

  expect(turns.map(result)).toEqual([
    { count: 1, text: '1: {"name":"a"}' },
    { count: 1, text: '1: {"name":"b"}' },
  ])

  const marker = basename(root.path)
  expect(JSON.stringify(h.model.doStreamCalls)).not.toContain(marker)
  for (const session of [a, b])
    expect(JSON.stringify(await h.getTurns(session.id))).not.toContain(marker)
})

it('模型不能指定其他工作区，宿主撤销项目后只能读取已有历史', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'profile-'))
  using db = new DatabaseSync(':memory:')
  const projects = createProjects(root.path)
  await using h = projectHarness(db, projects)
  const session = await h.createSession({ profileId: 'a' })
  await session.runTurn('查项目')
  const history = await h.getTurns(session.id)
  expect(history).toHaveLength(1)

  for (const extra of [
    {
      cwd: projects.get('b'),
    },
    {
      workspace: projects.get('b'),
    },
    { profileId: 'b' },
  ]) {
    const input = { path: 'package.json', ...extra }
    expect(fileTools.read_file.inputSchema.safeParse(input).success).toBe(false)
  }

  projects.delete('a')

  await expect(session.runTurn('再查')).rejects.toThrow('项目不可用')
  expect(h.model.doStreamCalls).toHaveLength(2)
  expect(await h.getTurns(session.id)).toEqual(history)
})

it('重开文件库后从历史分支，继承项目归属并独立续写', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'history-'))
  const projects = createProjects(root.path)
  const file = join(root.path, 'test.sqlite')

  async function firstRun(): Promise<string> {
    using db = new DatabaseSync(file)
    await using h = projectHarness(db, projects)
    const session = await h.createSession({ profileId: 'b' })
    await session.runTurn('第一次')
    return session.id
  }

  const id = await firstRun()
  using db = new DatabaseSync(file)
  await using h = projectHarness(db, projects)
  const session = await h.openSession(id)
  expect(session.profileId).toBe('b')

  const [first] = await h.getTurns(id)
  assert.ok(first)
  expect(first.userMessage.content).toBe('第一次')

  const branch = await h.forkSession(id, first.id)
  expect(branch.profileId).toBe('b')
  expect(result(await branch.runTurn('继续'))).toEqual({
    count: 1,
    text: '1: {"name":"b"}',
  })

  const prompt = h.model.doStreamCalls[0]?.prompt
  expect(prompt?.map(message => message.role)).toEqual([
    'system',
    'user',
    'assistant',
    'tool',
    'assistant',
    'user',
  ])

  const history = await h.getTurns(branch.id)
  expect(history.map(turn => turn.ownerSessionId)).toEqual([id, branch.id])
  expect(await h.getTurns(id)).toEqual([first])
})

it('重开文件库后仍等待原调用的审批，批准并继续后读取原项目文件', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'approval-'))
  const projects = createProjects(root.path)
  const file = join(root.path, 'test.sqlite')

  async function firstRun() {
    using db = new DatabaseSync(file)
    await using h = projectHarness(db, projects, 'ask')
    const session = await h.createSession({ profileId: 'a' })
    const turn = await session.runTurn('查项目')
    assert.ok(turn.status === 'paused')
    const approvalId = db.prepare('SELECT id FROM tool_approvals').get()?.id
    assert.ok(typeof approvalId === 'string')

    return { id: session.id, approvalId, pauseId: turn.pause.pauseId }
  }

  const { id, approvalId, pauseId } = await firstRun()
  using db = new DatabaseSync(file)
  await using h = projectHarness(db, projects)

  expect(await h.getTurns(id)).toEqual([])
  await expect(h.openSession(id)).rejects.toBeInstanceOf(IncompleteTurnError)
  const pause = await getPause(h, id)
  assert.ok(pause?.reason === 'tool-approval')
  expect(pause).toMatchObject({
    sessionId: id,
    pauseId,
    status: 'waiting',
    calls: [
      {
        hasSideEffects: false,
        approvalRequest: { id: approvalId, decision: null },
      },
    ],
  })
  expect(h.model.doStreamCalls).toHaveLength(0)

  const approvals = db.prepare(`
    SELECT
      a.id,
      a.decision,
      c.status,
      c.tool_name,
      json_extract(c.input_json, '$.path') AS path,
      p.reason AS pause_reason,
      p.id AS pause_id
    FROM tool_approvals a
    JOIN tool_calls c USING (step_id, call_id)
    JOIN steps s ON s.id = c.step_id
    JOIN turns t ON t.id = s.turn_id
    JOIN turn_pauses p ON p.id = a.pause_id AND p.step_id = s.id AND p.turn_id = t.id
    WHERE t.session_id = ? AND t.reason IS NULL
  `).all(id)
  expect(approvals).toEqual([
    {
      id: approvalId,
      decision: null,
      status: 'planned',
      tool_name: 'read_file',
      path: 'package.json',
      pause_id: pauseId,
      pause_reason: 'tool-approval',
    },
  ])

  await h.decideApproval(pause, {
    id: approvalId,
    decision: 'approved',
    decidedBy: 'reviewer',
  })
  const resumed = await h.resumeSession(pause)
  expect(result(resumed)).toEqual({ count: 1, text: '1: {"name":"a"}' })
  expect(h.model.doStreamCalls).toHaveLength(1)
  expect(await h.getTurns(id)).toHaveLength(1)
})
