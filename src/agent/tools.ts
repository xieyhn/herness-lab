import type { ToolResultPart } from 'ai'
import type { RecordProgress, ToolProgress } from './store.ts'
import type { GetTool, ToolExecutionMode } from './tool-catalog.ts'
import type { ToolCallPlan } from './tool-plan.ts'
import PQueue from 'p-queue'
import { deniedOutput } from './tool-plan.ts'

interface LocalToolBatch {
  toolCallPlans: ToolCallPlan[]
  maxConcurrentTools: number
  getTool: GetTool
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
    toolCallPlans,
    getTool,
    maxConcurrentTools,
    signal,
    record,
  } = batch

  if (!toolCallPlans.length)
    return []

  const queue = new PQueue({ concurrency: maxConcurrentTools })

  let failed = false

  function createTask({ call, decision }: ToolCallPlan): ToolTask {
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

    if (decision.action === 'deny') {
      return {
        executionMode: 'exclusive',

        run: async () => ({
          type: 'tool-result',
          toolCallId,
          toolName,
          output: deniedOutput(),
        }),
      }
    }

    if (decision.action !== 'allow')
      throw new Error('调用尚不可执行')

    const tool = getTool(call.toolName)

    if (!tool)
      throw new Error('已计划的工具不可用')

    function stopped(): Promise<ToolResultPart> {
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

        const output = structuredClone(await tool.execute(call.input))

        return finish({ outcome: 'returned', output })
      },
    }
  }

  async function runTask(task: ToolTask): Promise<ToolResultPart> {
    try {
      return await task.run()
    }
    catch (error) {
      failed = true
      throw error
    }
  }

  const groups = groupToolCalls(toolCallPlans.map(createTask))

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
