import type { Context } from '@deepseek-ai/cordis'
import type { Awaitable } from './types.ts'

export function watchAgentStartup(
  ownerCtx: Context,
  loopSignal: AbortSignal,
  callerSignal?: AbortSignal,
) {
  const controller = new AbortController()

  let active = true

  const unbindOwner = ownerCtx.effect(() => () => {
    if (active)
      controller.abort(new Error('Agent 启动期间调用方正在关闭'))
  }, 'agentLoop.startup()')

  function onCallerAbort() {
    const reason = callerSignal?.reason

    controller.abort(reason instanceof Error
      ? reason
      : new Error('Agent 启动已取消', { cause: reason }))
  }

  if (callerSignal?.aborted)
    onCallerAbort()
  else
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true })

  function stopWatching() {
    if (!active)
      return

    active = false

    callerSignal?.removeEventListener('abort', onCallerAbort)
  }

  return {
    signal: AbortSignal.any([
      loopSignal,
      controller.signal,
    ]),

    stopWatching,
    unbindOwner,
  }
}

export async function waitForStartupStep<T>(
  signal: AbortSignal,
  start: () => Awaitable<T>,
  onLateResult?: (value: T) => Promise<void>,
): Promise<T> {
  signal.throwIfAborted()

  const aborted = Promise.withResolvers<never>()
  const onAbort = () => aborted.reject(signal.reason)

  signal.addEventListener('abort', onAbort, { once: true })

  const pending = Promise.resolve().then(() => {
    signal.throwIfAborted()
    return start()
  })

  try {
    return await Promise.race([
      pending,
      aborted.promise,
    ])
  }
  catch (error) {
    if (signal.aborted && onLateResult)
      void pending.then(onLateResult, () => undefined)
    throw error
  }
  finally {
    signal.removeEventListener('abort', onAbort)
  }
}
