import type { ToolCallBlock, ToolResultBlock } from '../message/types.ts'
import type { StepPosition } from '../session/events.ts'
import type { StepTools } from '../tools/types.ts'
import type { TurnContext } from './types.ts'
import pLimit from 'p-limit'
import { ZodError } from 'zod'

async function executeOne(
  signal: AbortSignal,
  call: ToolCallBlock,
  stepTools: StepTools,
): Promise<ToolResultBlock['outcome']> {
  if (signal.aborted)
    return { ok: false, error: '用户已停止生成，本次调用未执行。' }

  const tool = stepTools.resolve(call.name)

  if (!tool)
    return { ok: false, error: '本次请求未提供该工具，或该工具已不可用。' }

  try {
    const value = await tool.execute(call.input)

    return { ok: true, value }
  }
  catch (error) {
    const message = error instanceof ZodError
      ? '工具参数或数据格式无效，请核对工具描述。'
      : '工具执行失败。'

    return { ok: false, error: message }
  }
}

function* groupToolCalls(
  calls: ToolCallBlock[],
  canRunInParallel: (name: string) => boolean,
) {
  let parallelCalls: ToolCallBlock[] = []

  for (const call of calls) {
    if (canRunInParallel(call.name)) {
      parallelCalls.push(call)
      continue
    }

    if (parallelCalls.length) {
      yield parallelCalls
      parallelCalls = []
    }

    yield [call]
  }

  if (parallelCalls.length)
    yield parallelCalls
}

export async function executeToolCalls(
  context: TurnContext,
  position: StepPosition,
  calls: ToolCallBlock[],
  stepTools: StepTools,
) {
  const { session, options } = context.agent
  const limit = pLimit(options.maxParallelToolCalls)

  function canRunInParallel(name: string) {
    return stepTools.resolve(name)?.parallelSafe === true
  }

  for (const group of groupToolCalls(calls, canRunInParallel)) {
    const completed: ToolResultBlock[] = []
    let nextResultIndex = 0

    await limit.map(group, async (call, index) => {
      session.append({
        type: 'tool/call',
        data: { ...position, call },
      })

      const outcome = await executeOne(context.signal, call, stepTools)

      completed[index] = {
        type: 'tool-result',
        toolCallId: call.id,
        outcome,
      }

      while (true) {
        const result = completed[nextResultIndex]

        if (!result)
          break

        session.append({
          type: 'tool/result',
          data: { ...position, result },
        })

        nextResultIndex += 1
      }
    })
  }
}
