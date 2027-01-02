import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, expect, it, vi } from 'vitest'
import { createHarness } from '../src/harness.ts'
import { resolveShellConfig } from '../src/shell/config.ts'
import { executeShell } from '../src/shell/execute.ts'
import { createSqliteSessionCatalog } from '../src/storage/sqlite-catalog.ts'
import { shell } from '../src/tools/shell.ts'
import { openWorkspace } from '../src/workspace/workspace.ts'
import { toolModel } from './model.ts'

const env = {
  PATH: [
    dirname(process.execPath),
    process.env.PATH,
  ].join(delimiter),
  SystemRoot: process.env.SystemRoot,
}

function request(cwd: string, command: string) {
  return {
    ...resolveShellConfig({ env, timeoutMs: 5_000, terminationGraceMs: 100 }),
    cwd,
    command,
    signal: new AbortController().signal,
  }
}

it('宿主配置缺省时使用约定值，无效的超时和字节预算在启动前报错', () => {
  expect(resolveShellConfig({ env })).toMatchObject({
    timeoutMs: 120_000,
    maxOutputBytes: 32_768,
    terminationGraceMs: 2_000,
  })

  expect(() => resolveShellConfig({ env, timeoutMs: 0 })).toThrow('timeoutMs')
  expect(() => resolveShellConfig({ env, terminationGraceMs: Number.NaN })).toThrow('terminationGraceMs')
  expect(() => resolveShellConfig({ env, maxOutputBytes: -1 })).toThrow('maxOutputBytes')
})

it('启动失败与取消发生在执行前时都不产生文件', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'shell-start-'))
  const options = request(root.path, 'echo started > started.txt')

  expect(await executeShell({
    ...options,
    executable: join(root.path, 'missing'),
  })).toEqual({ status: 'spawn-failed' })
  expect(await executeShell({
    ...options,
    signal: AbortSignal.abort(),
  })).toMatchObject({ status: 'cancelled' })
  expect(existsSync(join(root.path, 'started.txt'))).toBe(false)
})

it.skipIf(process.platform === 'win32')('文件描述符耗尽时能接收启动错误，不访问尚未创建的管道', () => {
  // 只限制测试子进程的文件描述符，退出后由系统回收。
  const program = `
    import { openSync } from 'node:fs'
    import { executeShell } from './src/shell/execute.ts'
    import { resolveShellConfig } from './src/shell/config.ts'

    const options = resolveShellConfig({ env: {} })
    try {
      for (let i = 0; i < 96; i++) openSync('/dev/null', 'r')
    } catch (error) {
      if (error.code !== 'EMFILE') throw error
    }
    const result = await executeShell({
      ...options, command: 'exit 0', cwd: process.cwd(), signal: new AbortController().signal,
    })
    if (result.status !== 'spawn-failed') process.exitCode = 1
  `

  execFileSync('/bin/sh', [
    '-c',
    'ulimit -n 96 && exec "$1" --input-type=module',
    'sh',
    process.execPath,
  ], { input: program, timeout: 5_000 })
})

it('进程只使用宿主明确传入的覆盖率目录，启动时不改写审批配置', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'shell-env-'))
  const options = request(root.path, 'node env.cjs')
  writeFileSync(join(root.path, 'env.cjs'), 'process.stdout.write(process.env.NODE_V8_COVERAGE ?? "unset")')
  vi.stubEnv('NODE_V8_COVERAGE', join(root.path, 'coverage'))
  try {
    const result = await executeShell(options)
    expect(result).toMatchObject({
      status: 'exited',
      exitCode: 0,
      stdout: { text: 'unset' },
    })
    expect(options.env).not.toHaveProperty('NODE_V8_COVERAGE')
  }
  finally {
    vi.unstubAllEnvs()
  }
})

it('超量输出后持续消费两路管道，分别保留首尾', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'shell-stream-'))
  writeFileSync(join(root.path, 'logs.cjs'), [
    'const log = "x".repeat(2 * 1024 * 1024)',
    'process.stdout.write("out: " + log + " passed")',
    'process.stderr.write("err: " + log + " failed")',
  ].join('\n'))

  const result = await executeShell({
    ...request(root.path, 'node logs.cjs'),
    maxOutputBytes: 19,
  })

  expect(result).toMatchObject({
    status: 'exited',
    exitCode: 0,
    stdout: { text: 'out: xx\n…\n passed', clipped: true },
    stderr: { text: 'err: xx\n…\n failed', clipped: true },
  })
})

it.skipIf(process.platform === 'win32')('进程收到信号时保留信号名称', async () => {
  const result = await executeShell(request(tmpdir(), 'kill -TERM $$'))
  expect(result).toMatchObject({ status: 'signaled', signal: 'SIGTERM' })
})

// 两层进程故意忽略 SIGTERM，验证宽限期结束后仍能回收不持有输出管道的后代。
function createWorker(project: string): void {
  writeFileSync(join(project, 'run.cjs'), [
    'const { spawn } = require("node:child_process")',
    'const worker = spawn(process.execPath, ["worker.cjs"], { stdio: "ignore" })',
    'process.on("SIGTERM", () => {})',
    'worker.on("exit", () => process.exit(0))',
  ].join('\n'))
  writeFileSync(join(project, 'worker.cjs'), [
    'const fs = require("node:fs")',
    'process.on("SIGTERM", () => {})',
    'setTimeout(() => process.exit(1), 12_000)',
    'fs.writeFileSync("worker.txt", String(process.ppid) + " " + process.pid)',
  ].join('\n'))
}

function expectWorkerStopped(project: string): void {
  const pids = readFileSync(join(project, 'worker.txt'), 'utf8').split(' ').map(Number)
  expect(pids).toHaveLength(2)
  for (const pid of pids) {
    expect(pid).toBeGreaterThan(1)
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
  }
}

it('超时后回收命令及其子进程，保留已收集的输出', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'shell-timeout-'))
  createWorker(root.path)
  const result = await executeShell({
    ...request(root.path, 'echo starting; node run.cjs'),
    timeoutMs: 1_500,
  })

  expect(result).toMatchObject({
    status: 'timed-out',
    stdout: {
      text: expect.stringContaining('starting'),
    },
  })
  expectWorkerStopped(root.path)
}, 10_000)

it.each(['用户取消', 'Harness 关闭'])('%s后等待进程退出，保存确定结果且不再请求模型', async (operation) => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'shell-stop-'))
  createWorker(root.path)
  using db = new DatabaseSync(':memory:')
  const model = toolModel('shell', { command: 'node run.cjs' })
  const resource = await openWorkspace(root.path, {
    shell: { env, terminationGraceMs: 100 },
  })
  const harness = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    tools: { shell },
    models: [model],
    async resolveProfile() {
      return {
        resource,
        defaultModel: model,
        instructions: '检查进程',
        tools: { shell: 'allow' },
      }
    },
  })

  try {
    const session = await harness.createSession({ profileId: 'project' })
    const controller = new AbortController()
    const running = session.runTurn('执行检查', { signal: controller.signal })
    await vi.waitFor(() => expect(existsSync(join(root.path, 'worker.txt'))).toBe(true), { timeout: 4_000 })

    if (operation === '用户取消') {
      controller.abort()
      expect(await running).toMatchObject({ status: 'finished', reason: 'aborted' })
    }
    else {
      const interrupted = expect(running).rejects.toThrow('Harness 已关闭')
      await harness.close()
      await interrupted
    }

    expectWorkerStopped(root.path)
    expect(model.doStreamCalls).toHaveLength(1)
    const call = db.prepare('SELECT status, model_output_json FROM tool_calls').get()
    assert.ok(call && typeof call.model_output_json === 'string')
    expect(call.status).toBe('returned')
    expect(JSON.parse(call.model_output_json)).toMatchObject({
      type: 'json',
      value: { status: 'cancelled' },
    })
  }
  finally {
    await harness.close()
  }
}, 12_000)
