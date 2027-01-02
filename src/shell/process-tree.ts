import type { ChildProcess } from 'node:child_process'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const runProgram = promisify(execFile)
export const cleanupTimeoutMs = 2_000

// 进程组长退出后，同组子进程仍可能在执行或持有输出管道。
function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal)
    return true
  }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH')
      return false

    throw error
  }
}

async function waitForGroupExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = performance.now() + timeoutMs
  while (signalGroup(pid, 0)) {
    const remaining = deadline - performance.now()
    if (remaining <= 0)
      return false

    await delay(Math.min(remaining, 25))
  }

  return true
}

export async function stopProcessTree(child: ChildProcess, graceMs: number): Promise<boolean> {
  const pid = child.pid
  if (pid === undefined || pid <= 1)
    return false

  try {
    if (process.platform === 'win32') {
      if (child.exitCode !== null || child.signalCode !== null)
        return true

      const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')
      await runProgram(taskkill, [
        '/PID',
        String(pid),
        '/T',
        '/F',
      ], {
        windowsHide: true,
        timeout: cleanupTimeoutMs,
      })
      return true
    }

    if (!signalGroup(pid, 'SIGTERM') || await waitForGroupExit(pid, graceMs))
      return true

    return !signalGroup(pid, 'SIGKILL') || await waitForGroupExit(pid, cleanupTimeoutMs)
  }
  catch {
    // 无法确认整棵进程树时，仍尽量停止直接子进程，由调用方报告未确认。
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL')
    return false
  }
}
