import z from 'zod'

export const pausedTurnRefSchema = z.object({
  sessionId: z.string().min(1),
  turnId: z.int().positive(),
  stepNo: z.int().positive(),
})

export type PausedTurnRef = z.infer<typeof pausedTurnRefSchema>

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
  id: z.uuid(),
  requestedAt: z.iso.datetime(),
  decision: decision.nullable(),
  decidedBy: actor.nullable(),
  decidedAt: z.iso.datetime().nullable(),
  comment: z.string().nullable(),
})

const recordedToolCallSchema = z.object({
  toolCallId: z.string(),
  toolName: z.string().min(1),
  input: z.json(),
  permission: z.enum(['allow', 'ask', 'deny']),
  permissionReason: z.string().nullable(),
  approvalRequest: approvalRequestSchema.nullable(),
}).refine(call => (call.permission === 'ask') === (call.approvalRequest !== null), '调用与审批记录不一致')

export type RecordedToolCall = z.infer<typeof recordedToolCallSchema>

export const stepApprovalDetailsSchema = pausedTurnRefSchema.extend({
  type: z.literal('tool-approval'),
  profileId: z.string().min(1),
  calls: z.array(recordedToolCallSchema).refine(calls => calls.some(call => call.approvalRequest !== null)),
})

export type StepApprovalDetails = z.infer<typeof stepApprovalDetailsSchema>

export function hasPendingApproval(call: RecordedToolCall): boolean {
  return call.approvalRequest?.decision === null
}
