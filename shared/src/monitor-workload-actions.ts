import { z } from 'zod'
import { NodeCapabilityStatusSchema } from './monitor-capabilities.js'

export const WorkloadTargetSchema = z.string().regex(/^workload[.](docker|kubernetes)[.][a-f0-9]{12,64}$/)
export const WorkloadOperationSchema = z.enum(['start', 'stop', 'restart', 'logs'])
export const WorkloadActionInputSchema = z
    .object({ target: WorkloadTargetSchema, operation: WorkloadOperationSchema })
    .strict()
export const WorkloadCommandSchema = WorkloadActionInputSchema.extend({ id: z.uuid() })
export const WorkloadResultSchema = z.object({
    id: z.uuid(),
    status: z.enum(['done', 'failed', 'unavailable']),
    logs: z.string().max(12_000).optional(),
})
export const WorkloadReportSchema = z.object({ result: WorkloadResultSchema.optional() })
export const WorkloadJobSchema = WorkloadCommandSchema.extend({
    status: z.enum(['queued', 'sent', 'expired', 'unknown', 'done', 'failed', 'unavailable']),
    logs: z.string().max(12_000).optional(),
})
export const WorkloadActionsSchema = z.object({
    available: z.boolean(),
    job: WorkloadJobSchema.nullable(),
    capabilities: NodeCapabilityStatusSchema.optional(),
})
export type WorkloadActionInput = z.infer<typeof WorkloadActionInputSchema>
export type WorkloadOperation = z.infer<typeof WorkloadOperationSchema>
export type WorkloadActions = z.infer<typeof WorkloadActionsSchema>
