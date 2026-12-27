import type { ToolCallBlock, ToolResultBlock } from '../message/types.ts'
import type { StepPosition } from '../session/events.ts'
import type { StepTools } from '../tools/types.ts'
import type { TurnContext } from './types.ts'
import pLimit from 'p-limit'
import { ZodError } from 'zod'
import { readToolResult } from '../tools/read-tool-result.ts'
import { prepareToolResult, readResultPage } from './tool-result.ts'

async function executeOne(
  context: TurnContext,
  call: ToolCallBlock,
  stepTools: StepTools,
): Promise<ToolResultBlock['outcome']> {
  if (context.signal.aborted)
    return { ok: false, error: '用户已停止生成，本次调用未执行。' }

  const tool = stepTools.resolve(call.name)

  if (!tool)
    return { ok: false, error: '本次请求未提供该工具，或该工具已不可用。' }

  try {
    const value = await tool.execute(call.input, {
      readResultPage: (seq, offset) => readResultPage(
        context.agent.session,
        seq,
        offset,
      ),
    })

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

      const outcome = await executeOne(context, call, stepTools)

      completed[index] = {
        type: 'tool-result',
        toolCallId: call.id,
        outcome,
      }

      while (true) {
        const result = completed[nextResultIndex]
        const completedCall = group[nextResultIndex]

        if (!result || !completedCall)
          break

        const reader = readToolResult.schema.name

        const canPage = completedCall.name !== reader
          && stepTools.resolve(reader) !== undefined

        const pageSize = canPage
          ? options.toolResultPageChars
          : undefined

        const data = prepareToolResult(result, session.seq, pageSize)

        session.append({
          type: 'tool/result',
          data: {
            ...position,
            ...data,
          },
        })

        nextResultIndex += 1
      }
    })
  }
}
