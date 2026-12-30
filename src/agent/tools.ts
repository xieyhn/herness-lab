import type { ToolResultPart, ToolSet, TypedToolCall } from 'ai'
import type { ModelRequestResult } from './model-request.ts'
import type { RecordProgress, ToolProgress } from './store.ts'
import type { GetTool, ToolExecutionMode } from './tool-catalog.ts'
import PQueue from 'p-queue'

interface LocalToolBatch<Tools extends ToolSet> {
  calls: TypedToolCall<Tools>[]
  maxConcurrentTools: number
  finishReason: ModelRequestResult['finishReason']
  getTool: GetTool<Tools>
  signal: AbortSignal
  record: RecordProgress
}

type ToolCompletion = Pick<
  Extract<ToolProgress, { type: 'tool-end' }>,
  'outcome' | 'output'
>

function skipped(value: string): ToolCompletion {
  return {
    outcome: 'skipped',
    output: {
      type: 'error-text',
      value,
    },
  }
}

interface ToolTask {
  executionMode: ToolExecutionMode
  run: () => Promise<ToolResultPart>
}

function groupToolCalls(tasks: ToolTask[]) {
  const groups: ToolTask[][] = []

  for (const task of tasks) {
    const last = groups.at(-1)

    if (task.executionMode === 'parallel' && last?.[0]?.executionMode === 'parallel')
      last.push(task)
    else
      groups.push([task])
  }

  return groups
}

export async function runLocalTools<Tools extends ToolSet>(batch: LocalToolBatch<Tools>) {
  const { calls, finishReason, getTool, maxConcurrentTools, signal, record } = batch

  if (!calls.length)
    return []

  const queue = new PQueue({ concurrency: maxConcurrentTools })

  let failed = false

  function planCall(call: TypedToolCall<Tools>): ToolTask {
    const { toolCallId, toolName } = call

    async function finish({ outcome, output }: ToolCompletion): Promise<ToolResultPart> {
      await record({
        type: 'tool-end',
        toolCallId,
        outcome,
        output,
      })

      return {
        type: 'tool-result',
        toolCallId,
        toolName,
        output,
      }
    }

    function skip(reason: string): ToolTask {
      return {
        executionMode: 'exclusive',
        run: () => finish(skipped(reason)),
      }
    }

    if (finishReason !== 'tool-calls')
      return skip(`模型以 ${finishReason} 结束，本次调用未执行`)

    if (call.dynamic)
      return skip('当前不支持动态工具调用')

    const tool = getTool(call.toolName)

    if (!tool)
      return skip('本轮未提供该工具')

    function stopped() {
      return finish(skipped(signal.aborted ? '用户已停止' : '同一步的其他调用失败'))
    }

    return {
      executionMode: tool.executionMode,

      async run() {
        if (signal.aborted || failed)
          return stopped()

        await record({ type: 'tool-start', toolCallId })

        if (signal.aborted || failed)
          return stopped()

        const output = await tool.execute(call.input)

        return finish({ outcome: 'returned', output })
      },
    }
  }

  async function runTask(task: ToolTask) {
    try {
      return await task.run()
    }
    catch (error) {
      failed = true
      throw error
    }
  }

  const groups = groupToolCalls(calls.map(planCall))

  const settled: PromiseSettledResult<ToolResultPart>[] = []

  for (const group of groups) {
    const jobs = group.map(task => queue.add(() => runTask(task)))

    settled.push(...await Promise.allSettled(jobs))
  }

  return settled.map((item) => {
    if (item.status === 'rejected')
      throw item.reason

    return item.value
  })
}
