import { ChildProcess, execFileSync } from 'node:child_process'
import { existsSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, expect, it, vi } from 'vitest'
import { createHarness } from '../src/harness.ts'
import { resolveShellConfig } from '../src/shell/config.ts'
import { executeShell } from '../src/shell/execute.ts'
import { stopProcessTree } from '../src/shell/process-tree.ts'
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

it('宿主配置缺省时使用约定值，无效超时和宽限期在启动前报错', () => {
  expect(resolveShellConfig({ env })).toMatchObject({
    timeoutMs: 120_000,
    terminationGraceMs: 2_000,
  })

  expect(() => resolveShellConfig({ env, timeoutMs: 0 })).toThrow('timeoutMs')
  expect(() => resolveShellConfig({ env, terminationGraceMs: Number.NaN })).toThrow('terminationGraceMs')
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
      stdout: 'unset',
      stderr: '',
    })
    expect(options.env).not.toHaveProperty('NODE_V8_COVERAGE')
  }
  finally {
    vi.unstubAllEnvs()
  }
})

it('两路管道独立收集完整长输出，保留开头的 BOM 和跨次写入的 UTF-8 字符', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'shell-stream-'))
  writeFileSync(join(root.path, 'logs.cjs'), [
    'const log = "x".repeat(1024 * 1024)',
    'const message = Buffer.from("🚀完成")',
    'process.stdout.write("\\uFEFF" + log)',
    'process.stdout.write(message.subarray(0, 2))',
    'process.stderr.write(log + "错误" + log)',
    'process.stdout.write(message.subarray(2))',
    'process.stdout.write(log)',
  ].join('\n'))

  const result = await executeShell(request(root.path, 'node logs.cjs'))

  const log = 'x'.repeat(1024 * 1024)
  expect(result).toMatchObject({
    status: 'exited',
    exitCode: 0,
    stdout: `\uFEFF${log}🚀完成${log}`,
    stderr: `${log}错误${log}`,
  })
})

it.skipIf(process.platform === 'win32')('进程收到信号时保留信号名称', async () => {
  const result = await executeShell(request(tmpdir(), 'kill -TERM $$'))
  expect(result).toMatchObject({ status: 'signaled', signal: 'SIGTERM' })
})

it.skipIf(process.platform === 'win32')('强制终止后探测暂时被拒绝，确认进程组消失才报告回收成功', async () => {
  const child = Object.assign(new ChildProcess(), { pid: 12345, exitCode: 0 })
  let forced = false
  let probes = 0
  using kill = vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
    if (signal === 'SIGKILL')
      forced = true
    if (signal === 0 && forced) {
      probes++
      const code = probes === 1
        ? 'EPERM'
        : 'ESRCH'
      throw Object.assign(new Error(code), { code })
    }
    return true
  })

  expect(await stopProcessTree(child, 1)).toBe(true)
  expect(probes).toBe(2)
  expect(kill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([
    [-child.pid, 'SIGTERM'],
    [-child.pid, 'SIGKILL'],
  ])
})

it.skipIf(process.platform === 'win32')('发送终止信号被拒绝时不把权限错误当成退出探测', async () => {
  const child = Object.assign(new ChildProcess(), { pid: 12345, exitCode: 0 })
  using kill = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
  })

  expect(await stopProcessTree(child, 1)).toBe(false)
  expect(kill.mock.calls).toEqual([
    [-child.pid, 'SIGTERM'],
  ])
})

it.skipIf(process.platform === 'win32')('直到清理时限仍无法探测进程组时保留未确认状态', async () => {
  const child = Object.assign(new ChildProcess(), { pid: 12345, exitCode: 0 })
  using kill = vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
    if (signal === 0)
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
    return true
  })

  expect(await stopProcessTree(child, 1)).toBe(false)
  expect(kill).toHaveBeenCalledWith(-child.pid, 'SIGKILL')
  expect(kill).toHaveBeenLastCalledWith(-child.pid, 0)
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
    stdout: expect.stringContaining('starting'),
  })
  expectWorkerStopped(root.path)
}, 10_000)

it.each(['用户取消', 'Harness 关闭'])('%s后等待进程退出，保存确定结果且不再请求模型', async (operation) => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'shell-stop-'))
  createWorker(root.path)
  using db = new DatabaseSync(':memory:')
  const model = toolModel('shell', { command: 'node run.cjs' })
  const workspace = await openWorkspace(root.path, {
    shell: { env, terminationGraceMs: 100 },
  })
  const harness = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    tools: { shell },
    models: [model],
    async resolveProfile() {
      return {
        workspace,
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
    const call = db.prepare('SELECT status, model_visible_output_json FROM tool_calls').get()
    assert.ok(call && typeof call.model_visible_output_json === 'string')
    expect(call.status).toBe('returned')
    expect(JSON.parse(call.model_visible_output_json)).toMatchObject({
      type: 'json',
      value: { status: 'cancelled' },
    })
  }
  finally {
    await harness.close()
  }
}, 12_000)
