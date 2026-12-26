import type { ToolCallBlock, ToolResultBlock } from '../message/types.ts'
import type { StepPosition } from '../session/events.ts'
import type { ToolSchema } from '../tools/types.ts'
import type { TurnContext } from './types.ts'
import { ZodError } from 'zod'

async function executeOne(
  { agent, signal }: TurnContext,
  call: ToolCallBlock,
  tools: ToolSchema[],
): Promise<ToolResultBlock['outcome']> {
  if (signal.aborted)
    return { ok: false, error: '用户已停止生成，本次调用未执行。' }

  if (!tools.some(tool => tool.name === call.name))
    return { ok: false, error: '本次请求没有提供该工具。' }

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

export async function executeToolCalls(
  context: TurnContext,
  position: StepPosition,
  calls: ToolCallBlock[],
  tools: ToolSchema[],
) {
  const { session } = context.agent

  for (const call of calls) {
    session.append({
      type: 'tool/call',
      data: { ...position, call },
    })

    const outcome = await executeOne(context, call, tools)

    const result: ToolResultBlock = {
      type: 'tool-result',
      toolCallId: call.id,
      outcome,
    }

    session.append({
      type: 'tool/result',
      data: { ...position, result },
    })
  }
}
