import { z } from 'zod'
import { NodeCapabilityStatusSchema } from './monitor-capabilities.js'
import { WorkloadCommandSchema } from './monitor-workload-actions.js'

export const MONITOR_TASK_LIST_MAX_BYTES = 1_048_576
export const MONITOR_TASK_LIST_MAX_PROCESSES = 4096
export const MONITOR_TASK_LIST_MAX_AGE_MS = 60_000
export const MONITOR_TASK_VIEWER_LEASE_SECONDS = 15

export const MonitorTaskPlatformSchema = z.enum(['linux', 'macos', 'windows'])
const target = {
    pid: z.number().int().positive().max(2147483647),
    started: z.string().regex(/^\d{1,24}$/),
}
export const MonitorTaskTargetSchema = z.object(target).strict()
export const MonitorTaskTotalsSchema = z.object({
    count: z.number().int().min(0),
    running: z.number().int().min(0),
    sleeping: z.number().int().min(0),
    cpu: z.number().finite().min(0),
    memory: z.number().int().min(0),
})
export const MonitorTaskProcessSchema = z.object({
    ...target,
    name: z.string().min(1).max(120),
    cpu: z.number().finite().min(0),
    memory: z.number().int().min(0),
    canQuit: z.boolean(),
    appName: z.string().min(1).max(120).optional(),
    status: z.string().min(1).max(32).optional(),
    user: z.string().min(1).max(64).optional(),
    parentPid: z.number().int().min(0).max(2147483647).optional(),
    memoryPercent: z.number().finite().min(0).max(100).optional(),
    virtualMemory: z.number().int().min(0).optional(),
    gpuPercent: z.number().finite().min(0).max(100).optional(),
    networkReceivedPerSec: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    networkSentPerSec: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    diskRead: z.number().int().min(0).optional(),
    diskWritten: z.number().int().min(0).optional(),
    totalDiskRead: z.number().int().min(0).optional(),
    totalDiskWritten: z.number().int().min(0).optional(),
    runTime: z.number().int().min(0).optional(),
    exe: z.string().min(1).max(260).optional(),
    command: z.string().min(1).max(300).optional(),
})
export const MonitorTaskListProcessSchema = MonitorTaskProcessSchema.omit({
    exe: true,
    command: true,
    virtualMemory: true,
})
export const MonitorTaskListSchema = z.object({
    processes: z.array(MonitorTaskListProcessSchema).max(MONITOR_TASK_LIST_MAX_PROCESSES),
    totals: MonitorTaskTotalsSchema,
    truncated: z.boolean(),
})
export const MonitorTaskCommandSchema = MonitorTaskTargetSchema.extend({ id: z.uuid() })
const outcome = z.enum(['stopped', 'unavailable', 'failed'])
export const MonitorTaskReportSchema = z.object({
    processes: z.array(MonitorTaskProcessSchema).max(200),
    result: z.object({ id: z.uuid(), status: outcome }).optional(),
})
export const MonitorTaskJobSchema = z.object({
    id: z.uuid(),
    name: z.string(),
    pid: target.pid,
    status: z.enum(['queued', 'sent', 'expired', 'unknown', ...outcome.options]),
})
export const MonitorTasksSchema = z.object({
    available: z.boolean(),
    processes: z.array(MonitorTaskProcessSchema),
    totals: MonitorTaskTotalsSchema.optional(),
    truncated: z.boolean().optional(),
    complete: z.boolean().optional(),
    lean: z.boolean().optional(),
    job: MonitorTaskJobSchema.nullable(),
    refreshIntervalMs: z.number().int().min(10).max(60_000).nullable().optional(),
    capabilities: NodeCapabilityStatusSchema.optional(),
})
export const MonitorIngestResultSchema = z.object({
    ok: z.literal(true),
    refreshIntervalMs: z.number().int().min(10).max(60_000).optional(),
    task: MonitorTaskCommandSchema.optional(),
    workloadCommand: WorkloadCommandSchema.optional(),
    taskList: z.literal('full').optional(),
    processWatches: z.array(z.string().min(1).max(120)).max(20).optional(),
})

export type MonitorTaskTotals = z.infer<typeof MonitorTaskTotalsSchema>
export type MonitorTaskListProcess = z.infer<typeof MonitorTaskListProcessSchema>
export type MonitorTaskList = z.infer<typeof MonitorTaskListSchema>
export type MonitorTaskProcess = z.infer<typeof MonitorTaskProcessSchema>
export type MonitorTasks = z.infer<typeof MonitorTasksSchema>
export type MonitorTaskTarget = z.infer<typeof MonitorTaskTargetSchema>
export type MonitorIngestResult = z.infer<typeof MonitorIngestResultSchema>
