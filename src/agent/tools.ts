import type { ToolResultPart } from 'ai'
import type { RecordProgress, ToolProgress } from './store.ts'
import type { GetTool, ToolExecutionMode } from './tool-catalog.ts'
import type { ToolAction } from './tool-plan.ts'
import PQueue from 'p-queue'
import { processToolOutput } from './tool-output.ts'

interface LocalToolBatch {
  actions: ToolAction[]
  maxConcurrentTools: number
  getTool: GetTool
  signal: AbortSignal
  runtimeSignal: AbortSignal
  record: RecordProgress
}

type ToolCompletion = Pick<
  Extract<ToolProgress, { type: 'tool-end' }>,
  'outcome' | 'output' | 'fullOutput'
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

function groupToolCalls(tasks: ToolTask[]): ToolTask[][] {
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

export async function runLocalTools(batch: LocalToolBatch): Promise<ToolResultPart[]> {
  const {
    actions,
    getTool,
    maxConcurrentTools,
    signal,
    runtimeSignal,
    record,
  } = batch

  if (!actions.length)
    return []

  const queue = new PQueue({ concurrency: maxConcurrentTools })

  let failure: { error: unknown } | undefined

  function createTask(action: ToolAction): ToolTask {
    if (action.action === 'reuse') {
      return {
        executionMode: 'exclusive',
        run: async () => action.result,
      }
    }

    const { call, recoveryData } = action
    const { toolCallId, toolName } = call

    async function finish(completion: ToolCompletion): Promise<ToolResultPart> {
      // 关闭时仍需保存确定的结果，否则重启会把已返回的副作用误判为待核对。
      await record({
        type: 'tool-end',
        toolCallId,
        ...completion,
      })

      return {
        type: 'tool-result',
        toolCallId,
        toolName,
        output: completion.output,
      }
    }

    const tool = getTool(call.toolName)

    if (!tool)
      throw new Error('已计划的工具不可用')

    function stopped(): Promise<ToolResultPart> {
      if (runtimeSignal.aborted)
        return finish(skipped('Harness 已关闭'))

      return finish(skipped(signal.aborted ? '用户已停止' : '同一步的其他调用失败'))
    }

    return {
      executionMode: tool.executionMode,

      async run() {
        if (signal.aborted)
          return stopped()

        await record({
          type: 'tool-start',
          toolCallId,
          reason: action.reason,
        })

        if (signal.aborted || failure)
          return stopped()

        // 查询页只进入模型历史，永远不成为下一次查询的原文。
        if (tool.kind === 'output-query') {
          const output = await tool.execute(call.input)
          return finish({ outcome: 'returned', output })
        }

        const output = tool.hasSideEffects
          ? await tool.execute(call.input, recoveryData)
          : await tool.execute(call.input)

        return finish({
          outcome: 'returned',
          ...processToolOutput(output, tool.maxToolOutputChars),
        })
      },
    }
  }

  async function runTask(task: ToolTask): Promise<ToolResultPart> {
    // 同批次写入失败时，尚未进入工具的计划留给下一次恢复。
    if (failure)
      throw failure.error
    runtimeSignal.throwIfAborted()

    try {
      return await task.run()
    }
    catch (error) {
      failure ??= { error }
      throw error
    }
  }

  const groups = groupToolCalls(actions.map(createTask))

  const settled: PromiseSettledResult<ToolResultPart>[] = []

  for (const group of groups) {
    if (failure)
      break
    runtimeSignal.throwIfAborted()

    const jobs = group.map(task => queue.add(() => runTask(task)))

    settled.push(...await Promise.allSettled(jobs))
  }

  return settled.map((item) => {
    if (item.status === 'rejected')
      throw item.reason

    return item.value
  })
}
