import type { RunControl } from './step.ts'

export function createAgentRuntime<Result>(
  execute: (prompt: string, control: RunControl) => Promise<Result>,
) {
  const lifetime = new AbortController()
  const activeRuns = new Set<Promise<Result>>()

  async function run(prompt: string, options: Partial<RunControl> = {}) {
    if (lifetime.signal.aborted)
      throw new Error(`Agent 已关闭，无法启动新任务`)

    const signal = options.signal
      ? AbortSignal.any([lifetime.signal, options.signal])
      : lifetime.signal

    const task = execute(prompt, { ...options, signal })
    activeRuns.add(task)

    try {
      return await task
    }
    finally {
      activeRuns.delete(task)
    }
  }

  async function close() {
    lifetime.abort()
    await Promise.allSettled(activeRuns)
  }

  return { run, close }
}
