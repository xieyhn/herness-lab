import z from 'zod'

const decision = z.enum(['approved', 'rejected'])
const actor = z.string().trim().min(1)

export const approvalReplySchema = z.object({
  id: z.uuid(),
  decision,
  decidedBy: actor,
  comment: z.string().optional(),
})

export type ApprovalReply = z.infer<typeof approvalReplySchema>

const approvalRequestSchema = z.object({
  purpose: z.enum(['execute', 'reconcile']),
  id: z.uuid(),
  requestedAt: z.iso.datetime(),
  decision: decision.nullable(),
  decidedBy: actor.nullable(),
  decidedAt: z.iso.datetime().nullable(),
  comment: z.string().nullable(),
})

export const recordedToolCallSchema = z.object({
  toolCallId: z.string(),
  toolName: z.string().min(1),
  input: z.json(),
  hasSideEffects: z.boolean(),
  preview: z.string().optional(),
  permission: z.enum(['allow', 'ask', 'deny']),
  permissionReason: z.string().nullable(),
  approvalRequest: approvalRequestSchema.nullable(),
}).refine((call) => {
  switch (call.permission) {
    case 'ask': return call.approvalRequest !== null
    case 'deny': return call.approvalRequest === null
    // 原计划获准后，恢复时可能因策略收紧产生新的审批。
    case 'allow': return true
  }
}, '调用与审批记录不一致')

export type RecordedToolCall = z.infer<typeof recordedToolCallSchema>

export function hasPendingApproval(call: RecordedToolCall): boolean {
  return call.approvalRequest?.decision === null
}
