import type { ChildProcessByStdio } from 'node:child_process'
import type { Readable } from 'node:stream'
import type { ShellCommand } from './config.ts'
import type { ShellOutput } from './output.ts'
import { spawn } from 'node:child_process'
import { addAbortListener, once } from 'node:events'
import { createOutputCollector } from './output.ts'
import { cleanupTimeoutMs, stopProcessTree } from './process-tree.ts'

interface ShellRequest extends ShellCommand {
  signal: AbortSignal
}

type ShellExit
  = { status: 'exited', exitCode: number }
    | { status: 'signaled', signal: NodeJS.Signals }
    | { status: 'timed-out' }
    | { status: 'cancelled' }

type ShellResult
  = { status: 'spawn-failed' }
    | { status: 'cleanup-unconfirmed' }
    | { status: 'output-failed' }
    | (ShellExit & {
      stdout: ShellOutput
      stderr: ShellOutput
      durationMs: number
    })

type ShellProcess = ChildProcessByStdio<null, Readable, Readable>

function launch({ executable, command, cwd, env }: ShellCommand): ShellProcess {
  const args = process.platform === 'win32'
    ? [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        command,
      ]
    : ['-c', '--', command]

  return spawn(executable, args, {
    cwd,
    // Node 会向传入的对象写入宿主的覆盖率目录，不能修改或扩充已批准的环境。
    env: { NODE_V8_COVERAGE: undefined, ...env },
    detached: process.platform !== 'win32',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

async function waitForClose(closed: Promise<void>): Promise<boolean> {
  const deadline = Promise.withResolvers<boolean>()
  using _timer = setTimeout(() => deadline.resolve(false), cleanupTimeoutMs)
  return Promise.race([
    closed.then(() => true),
    deadline.promise,
  ])
}

export async function executeShell(request: ShellRequest): Promise<ShellResult> {
  const { maxOutputBytes, signal, timeoutMs, terminationGraceMs } = request
  const stdout = createOutputCollector(maxOutputBytes)
  const stderr = createOutputCollector(maxOutputBytes)
  const started = performance.now()

  function result(exit: ShellExit): ShellResult {
    return {
      ...exit,
      stdout: stdout.result(),
      stderr: stderr.result(),
      durationMs: Math.round(performance.now() - started),
    }
  }

  if (signal.aborted)
    return result({ status: 'cancelled' })

  let child: ShellProcess
  try {
    child = launch(request)
    // 文件描述符耗尽时 Node 可能只发出 error，尚未创建输出管道。
    await once(child, 'spawn')
  }
  catch {
    return { status: 'spawn-failed' }
  }

  // 首个结束原因决定结果。进程退出与输出管道关闭分别等待。
  const end = Promise.withResolvers<ShellExit | { status: 'output-failed' }>()
  const closed = Promise.withResolvers<void>()
  let outputFailed = false

  function failOutput(): void {
    outputFailed = true
    end.resolve({ status: 'output-failed' })
  }

  child.stdout.on('data', stdout.append)
  child.stderr.on('data', stderr.append)
  child.stdout.on('error', failOutput)
  child.stderr.on('error', failOutput)
  child.on('error', failOutput)
  child.once('exit', (code, signal) => {
    if (code !== null)
      end.resolve({ status: 'exited', exitCode: code })
    else if (signal)
      end.resolve({ status: 'signaled', signal })
    else
      failOutput()
  })
  child.once('close', () => closed.resolve())

  using _cancellation = addAbortListener(signal, () => end.resolve({ status: 'cancelled' }))
  using _timeout = setTimeout(() => end.resolve({ status: 'timed-out' }), timeoutMs)
  const exit = await end.promise
  const stopped = await stopProcessTree(child, terminationGraceMs)
  if (!await waitForClose(closed.promise)) {
    child.stdout.destroy()
    child.stderr.destroy()
    child.unref()
    return { status: 'cleanup-unconfirmed' }
  }
  if (!stopped)
    return { status: 'cleanup-unconfirmed' }
  if (outputFailed || exit.status === 'output-failed')
    return { status: 'output-failed' }

  return result(exit)
}
