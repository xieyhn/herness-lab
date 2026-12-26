import type { ToolCallBlock, ToolResultBlock } from '../message/types.ts'
import type { StepPosition } from '../session/events.ts'
import type { ToolSchema } from '../tools/types.ts'
import type { TurnContext } from './types.ts'
import pLimit from 'p-limit'
import { ZodError } from 'zod'

async function executeOne(
  { agent, signal }: TurnContext,
  call: ToolCallBlock,
  allowedNames: Set<string>,
  parallel: boolean,
): Promise<ToolResultBlock['outcome']> {
  if (signal.aborted)
    return { ok: false, error: '用户已停止生成，本次调用未执行。' }

  if (!allowedNames.has(call.name))
    return { ok: false, error: '本次请求没有提供该工具。' }

  if (parallel && !agent.ctx.tools.canRunInParallel(call.name))
    return { ok: false, error: '工具并发设置已变化，本次调用未执行。' }

  try {
    const value = await agent.ctx.tools.execute(call.name, call.input)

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
  tools: ToolSchema[],
) {
  const { session, ctx, options } = context.agent
  const allowedNames = new Set(tools.map(tool => tool.name))
  const limit = pLimit(options.maxParallelToolCalls)

  function canRunInParallel(name: string) {
    return allowedNames.has(name) && ctx.tools.canRunInParallel(name)
  }

  for (const group of groupToolCalls(calls, canRunInParallel)) {
    const parallel = group.length > 1 && options.maxParallelToolCalls > 1
    const completed: ToolResultBlock[] = []
    let nextResultIndex = 0

    await limit.map(group, async (call, index) => {
      session.append({
        type: 'tool/call',
        data: { ...position, call },
      })

      const outcome = await executeOne(context, call, allowedNames, parallel)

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
