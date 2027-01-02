import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, expect, it } from 'vitest'
import { createHarness } from '../src/harness.ts'
import { createSqliteSessionCatalog } from '../src/storage/sqlite-catalog.ts'
import { fileTools } from '../src/tools/files.ts'
import { shell } from '../src/tools/shell.ts'
import { openWorkspace } from '../src/workspace/workspace.ts'
import { batchModel } from './model.ts'
import { getPause } from './pause.ts'

function shellProject(root: string, db: DatabaseSync, commands: string[]) {
  const project = join(root, 'project')
  const runs = join(project, 'runs.txt')
  mkdirSync(project)
  writeFileSync(join(project, 'check.cjs'), [
    'const fs = require("node:fs")',
    'fs.appendFileSync("runs.txt", process.argv[2] + ":" + process.env.BUILD_FLAVOR + "\\n")',
    'process.stdout.write(process.argv[2])',
    'process.stderr.write("diagnostic")',
  ].join('\n'))

  const model = batchModel(commands.map(command => ({
    toolName: 'shell',
    input: { command },
  })))

  const env = {
    PATH: [
      dirname(process.execPath),
      process.env.PATH,
    ].join(delimiter),
    SystemRoot: process.env.SystemRoot,
    BUILD_FLAVOR: 'fixture-only',
  }

  function open(policy: 'allow' | 'deny' | 'ask' | undefined) {
    const harness = createHarness({
      sessionCatalog: createSqliteSessionCatalog(db),
      models: [model],
      tools: { ...fileTools, shell },
      async resolveProfile() {
        const resource = await openWorkspace(project, {
          shell: { env },
        })

        return {
          resource,
          defaultModel: model,
          instructions: '检查当前项目',
          tools: {
            read_file: 'allow',
            create_file: 'ask',
            edit_file: 'ask',
            ...(policy && { shell: policy }),
          },
        }
      },
    })

    return { ...harness, [Symbol.asyncDispose]: harness.close }
  }

  return { open, project, model, runs, env }
}

it('只接受原始命令文本，拒绝空命令和模型指定的执行环境', () => {
  const command = '  node check.cjs run  '
  expect(shell.inputSchema.parse({ command })).toEqual({ command })
  for (const input of [
    { command: ' \n' },
    { command: 'node\0check.cjs' },
    { command, cwd: '..' },
    {
      command,
      env: { BUILD_FLAVOR: 'other' },
    },
  ]) {
    expect(shell.inputSchema.safeParse(input).success).toBe(false)
  }
})

it('宿主允许直接执行，模型收到文件工具指引、非零退出码和两路输出', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'shell-allow-'))
  using db = new DatabaseSync(':memory:')
  const { open, model, runs } = shellProject(root.path, db, ['node check.cjs test; exit 7'])
  await using h = open('allow')
  const session = await h.createSession({ profileId: 'project' })

  const turn = await session.runTurn('运行检查')

  expect(turn).toMatchObject({ status: 'finished', reason: 'stop' })
  const tool = model.doStreamCalls[0]?.tools?.find(tool => tool.name === 'shell')
  assert.ok(tool?.type === 'function')
  for (const name of [
    'find_files',
    'search_text',
    'read_file',
    'create_file',
    'edit_file',
  ])
    expect(tool.description).toContain(name)

  expect(readFileSync(runs, 'utf8')).toBe('test:fixture-only\n')
  expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject({
    role: 'tool',
    content: [
      {
        toolCallId: 'call-1',
        output: {
          type: 'json',
          value: {
            status: 'exited',
            exitCode: 7,
            durationMs: expect.any(Number),
            stdout: { text: 'test', clipped: false },
            stderr: { text: 'diagnostic', clipped: false },
          },
        },
      },
    ],
  })
})

it.each(['deny', undefined] as const)('宿主策略为 %s 时命令不会执行', async (policy) => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'shell-deny-'))
  using db = new DatabaseSync(':memory:')
  const { open, model, runs } = shellProject(root.path, db, ['node check.cjs blocked'])
  await using h = open(policy)
  const session = await h.createSession({ profileId: 'project' })

  const turn = await session.runTurn('运行检查')

  expect(turn).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(model.doStreamCalls[0]?.tools?.some(tool => tool.name === 'shell')).toBe(policy === 'deny')
  expect(existsSync(runs)).toBe(false)
  expect(db.prepare('SELECT 1 FROM tool_attempts').get()).toBeUndefined()
})

async function reviewCommands(h: ReturnType<typeof createHarness>, rejectedId?: string) {
  const session = await h.createSession({ profileId: 'project' })
  await session.runTurn('检查项目')
  const pause = await getPause(h, session.id)
  assert.ok(pause?.reason === 'tool-approval' && pause.status === 'waiting')

  for (const call of pause.calls) {
    assert.ok(call.approvalRequest?.purpose === 'execute')
    await h.decideApproval(pause, {
      id: call.approvalRequest.id,
      decision: call.toolCallId === rejectedId
        ? 'rejected'
        : 'approved',
      decidedBy: 'reviewer',
    })
  }

  return pause
}

it('同一步逐项审批，重启后只执行获准命令，按原顺序反馈拒绝和输出', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'shell-review-'))
  using db = new DatabaseSync(':memory:')
  const commands = ['node check.cjs first', 'node check.cjs second']
  const { open, model, project, runs } = shellProject(root.path, db, commands)
  const previous = open('ask')
  const pause = await reviewCommands(previous, 'call-1')
  await previous.close()

  expect(pause.calls.map(call => call.input)).toEqual(commands.map(command => ({ command })))
  for (const [index, call] of pause.calls.entries()) {
    expect(call.preview).toContain(commands[index])
    expect(call.preview).toContain(realpathSync(project))
  }
  const plans = db.prepare('SELECT preview, recovery_data_json FROM tool_calls').all()
  expect(JSON.stringify(plans)).not.toContain('fixture-only')
  expect(existsSync(runs)).toBe(false)

  await using h = open('ask')
  const turn = await h.resumeSession(pause)

  expect(turn).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(readFileSync(runs, 'utf8')).toBe('second:fixture-only\n')
  expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject({
    role: 'tool',
    content: [
      {
        toolCallId: 'call-1',
        output: { type: 'error-text', value: '用户拒绝了本次操作，操作未执行。' },
      },
      {
        toolCallId: 'call-2',
        output: {
          type: 'json',
          value: {
            stdout: { text: 'second' },
          },
        },
      },
    ],
  })
})

it.each(['项目目录', '环境变量'])('审批后更换%s，继续时不能执行旧命令', async (change) => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'shell-replaced-'))
  using db = new DatabaseSync(':memory:')
  const { open, model, project, runs, env } = shellProject(root.path, db, ['node check.cjs run'])
  const previous = open('ask')
  const pause = await reviewCommands(previous)
  await previous.close()

  const original = join(root.path, 'original')
  if (change === '项目目录') {
    renameSync(project, original)
    mkdirSync(project)
    copyFileSync(join(original, 'check.cjs'), join(project, 'check.cjs'))
  }
  else {
    env.BUILD_FLAVOR = 'changed'
  }

  await using h = open('ask')
  await h.resumeSession(pause)

  expect(existsSync(runs)).toBe(false)
  expect(existsSync(join(original, 'runs.txt'))).toBe(false)
  expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject({
    role: 'tool',
    content: [
      {
        output: { type: 'error-text' },
      },
    ],
  })
})

it('第二条命令执行后回执丢失，重启后复用首条结果，第二条报告未知且不再审批或重跑', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'shell-interrupt-'))
  using db = new DatabaseSync(':memory:')
  const { open, model, runs } = shellProject(root.path, db, ['node check.cjs one', 'node check.cjs two'])
  const previous = open('ask')
  const pause = await reviewCommands(previous)

  db.exec(`
    CREATE TEMP TRIGGER interrupt BEFORE UPDATE OF status ON tool_calls
    WHEN NEW.status = 'returned' AND NEW.call_id = 'call-2'
    BEGIN SELECT RAISE(ABORT, '回执丢失'); END;
  `)
  await expect(previous.resumeSession(pause)).rejects.toThrow('回执丢失')
  await previous.close()
  db.exec('DROP TRIGGER interrupt')

  await using h = open('ask')
  const interrupted = await getPause(h, pause.sessionId)
  assert.ok(interrupted?.reason === 'tool-interruption')
  expect(interrupted.calls.map(call => call.status)).toEqual(['returned', 'started'])
  expect(model.doStreamCalls).toHaveLength(1)

  const turn = await h.resumeSession(interrupted)

  expect(turn).toMatchObject({ status: 'finished', reason: 'stop' })
  expect(readFileSync(runs, 'utf8')).toBe('one:fixture-only\ntwo:fixture-only\n')
  const [saved] = await h.getTurns(pause.sessionId)
  expect(saved?.steps[0]?.localCalls.map(call => call.outcome)).toEqual(['returned', 'unresolved'])
  expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject({
    role: 'tool',
    content: [
      {
        toolCallId: 'call-1',
        output: {
          type: 'json',
          value: {
            stdout: { text: 'one' },
          },
        },
      },
      {
        toolCallId: 'call-2',
        output: { type: 'error-text', value: '无法确认原操作的结果。该操作可能已生效。' },
      },
    ],
  })
})
