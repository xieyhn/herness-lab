import z from 'zod'
import { recordedToolCallSchema } from './approvals.ts'

// 对外命令只接收定位信息，处理条件从持久化记录重新加载。
export const pauseRefSchema = z.object({
  sessionId: z.string().min(1),
  pauseId: z.uuid(),
})

export type PauseRef = z.infer<typeof pauseRefSchema>

export const storedToolStatus = z.enum([
  'planned',
  'started',
  'returned',
  'skipped',
  'reconciled',
  'unresolved',
])

const activePause = pauseRefSchema.extend({
  turnId: z.int().positive(),
  stepNo: z.int().positive(),
  profileId: z.string().min(1),
  status: z.enum(['waiting', 'ready']),
  createdAt: z.iso.datetime(),
})

const approvalPause = activePause.extend({
  reason: z.literal('tool-approval'),
  calls: z.array(recordedToolCallSchema)
    .refine(calls => calls.some(call => call.approvalRequest !== null)),
})

const interruptedTools = activePause.extend({
  reason: z.literal('tool-interruption'),
  status: z.literal('ready'),
  calls: z.array(z.object({
    toolCallId: z.string(),
    toolName: z.string().min(1),
    input: z.json(),
    hasSideEffects: z.boolean(),
    status: storedToolStatus,
  })),
})

const modelPause = activePause.extend({
  reason: z.literal('model-interruption'),
  status: z.literal('ready'),
  attemptCount: z.int().positive(),
})

export const turnPauseSchema = z.discriminatedUnion(
  'reason',
  [approvalPause, interruptedTools, modelPause],
)

export type ToolApprovalPause = z.infer<typeof approvalPause>
export type ToolInterruptionPause = z.infer<typeof interruptedTools>
export type TurnPause = z.infer<typeof turnPauseSchema>
