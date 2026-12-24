import { z } from 'zod'
import { NodeCapabilityStatusSchema } from './monitor-capabilities.js'
import { WorkloadCommandSchema } from './monitor-workload-actions.js'

export const MONITOR_TASK_LIST_MAX_BYTES = 1_048_576
export const MONITOR_TASK_LIST_MAX_PROCESSES = 4096
export const MONITOR_TASK_LIST_MAX_AGE_MS = 60_000
export const MONITOR_TASK_VIEWER_LEASE_SECONDS = 15

/** Optional control channel feature advertised in `hello.features` when the agent handles `processAction`. */
export const PROCESS_ACTION_FEATURE = 'processAction.v1'

export const MonitorProcessActionKindSchema = z.enum(['quit', 'forceQuit', 'suspend', 'resume', 'setPriority'])
export const MonitorProcessActionScopeSchema = z.enum(['process', 'tree'])
export const MonitorProcessPrioritySchema = z.enum(['low', 'belowNormal', 'normal'])
export const MonitorProcessActionOutcomeSchema = z.enum([
    'exited',
    'stillRunning',
    'done',
    'notSupported',
    'unavailable',
    'denied',
    'failed',
])
export const MonitorProcessActionCountsSchema = z.object({
    done: z.number().int().min(0),
    skipped: z.number().int().min(0),
    failed: z.number().int().min(0),
})
export const MonitorProcessActionResultSchema = z.object({
    status: MonitorProcessActionOutcomeSchema,
    counts: MonitorProcessActionCountsSchema.optional(),
    reason: z.string().max(300).optional(),
})

export const MonitorTaskPlatformSchema = z.enum(['linux', 'macos', 'windows'])
const target = {
    pid: z.number().int().positive().max(2147483647),
    started: z.string().regex(/^\d{1,24}$/),
}
export const MonitorTaskTargetSchema = z.object(target).strict()
export const ProcessActionArgsSchema = MonitorTaskTargetSchema.extend({
    action: MonitorProcessActionKindSchema,
    scope: MonitorProcessActionScopeSchema.default('process'),
    priority: MonitorProcessPrioritySchema.optional(),
})
    .strict()
    .superRefine((value, ctx) => {
        if (value.action === 'setPriority' && value.priority === undefined) {
            ctx.addIssue({
                code: 'custom',
                path: ['priority'],
                message: 'priority is required for setPriority',
            })
        } else if (value.action !== 'setPriority' && value.priority !== undefined) {
            ctx.addIssue({
                code: 'custom',
                path: ['priority'],
                message: 'priority is only allowed for setPriority',
            })
        }
    })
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
    started: target.started.optional(),
    action: MonitorProcessActionKindSchema.optional(),
    scope: MonitorProcessActionScopeSchema.optional(),
    priority: MonitorProcessPrioritySchema.optional(),
    status: z.enum([
        'queued',
        'sent',
        'expired',
        'unknown',
        ...outcome.options,
        'exited',
        'stillRunning',
        'done',
        'notSupported',
        'denied',
    ]),
    counts: MonitorProcessActionCountsSchema.optional(),
    reason: z.string().max(300).optional(),
})
export const ProcessDetailReasonSchema = z.enum(['permission', 'unsupported', 'gone'])
export type ProcessDetailReason = z.infer<typeof ProcessDetailReasonSchema>

export const processDetailField = <T extends z.ZodType>(value: T) =>
    z.discriminatedUnion('ok', [
        z.object({ ok: z.literal(true), value }),
        z.object({ ok: z.literal(false), reason: ProcessDetailReasonSchema }),
    ])

export type ProcessDetailField<T> = { ok: true; value: T } | { ok: false; reason: ProcessDetailReason }

export const ProcessOpenFilesSchema = z.object({
    count: z.number().int().min(0),
    /** Present only for local desktop inspection (capped at 50). Always omitted on remote nodes (Decision D7). */
    paths: z.array(z.string().max(512)).max(50).optional(),
    pathsTruncated: z.boolean().optional(),
    pathsSupported: z.boolean().optional(),
})

export const ProcessPortEntrySchema = z.object({
    protocol: z.enum(['tcp', 'udp']),
    family: z.enum(['ipv4', 'ipv6']),
    localAddress: z.string().max(64),
    localPort: z.number().int().min(0).max(65535),
    remoteAddress: z.string().max(64).optional(),
    remotePort: z.number().int().min(0).max(65535).optional(),
    state: z.string().max(32).optional(),
})

export const ProcessPortsSchema = z.object({
    connectionCount: z.number().int().min(0),
    ports: z.array(ProcessPortEntrySchema).max(200),
    truncated: z.boolean().optional(),
})

export const ProcessContainerSchema = z.object({
    id: z.string().min(1).max(128),
    runtime: z.enum(['docker', 'containerd', 'crio', 'podman', 'unknown']),
    target: z.string().max(180).optional(),
})

export const ProcessServiceSchema = z.object({
    manager: z.enum(['launchd', 'systemd', 'windowsServices']),
    name: z.string().min(1).max(256),
})

export const ProcessDetailsSchema = z.object({
    pid: target.pid,
    started: target.started,
    collectedAt: z.iso.datetime({ offset: true }),
    threads: processDetailField(z.number().int().min(0)),
    openFiles: processDetailField(ProcessOpenFilesSchema),
    ports: processDetailField(ProcessPortsSchema),
    container: processDetailField(ProcessContainerSchema.nullable()),
    service: processDetailField(ProcessServiceSchema.nullable()),
    exe: processDetailField(z.string().min(1).max(1024)),
    command: processDetailField(z.string().min(1).max(1024)),
    priority: processDetailField(z.number().int()),
})

export const ProcessDetailsJobSchema = z.object({
    id: z.uuid(),
    nodeId: z.uuid(),
    state: z.enum(['queued', 'sent', 'acked', 'running', 'succeeded', 'failed', 'expired', 'cancelled']),
    details: ProcessDetailsSchema.optional(),
    failureCode: z.string().max(64).optional(),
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
    processActionSupported: z.boolean().optional(),
    processDetailsSupported: z.boolean().optional(),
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
export type MonitorProcessActionKind = z.infer<typeof MonitorProcessActionKindSchema>
export type MonitorProcessActionScope = z.infer<typeof MonitorProcessActionScopeSchema>
export type MonitorProcessPriority = z.infer<typeof MonitorProcessPrioritySchema>
export type ProcessActionArgs = z.infer<typeof ProcessActionArgsSchema>
export type MonitorProcessActionOutcome = z.infer<typeof MonitorProcessActionOutcomeSchema>
export type MonitorProcessActionCounts = z.infer<typeof MonitorProcessActionCountsSchema>
export type MonitorProcessActionResult = z.infer<typeof MonitorProcessActionResultSchema>
export type MonitorTaskJob = z.infer<typeof MonitorTaskJobSchema>
export type MonitorIngestResult = z.infer<typeof MonitorIngestResultSchema>
export type ProcessOpenFiles = z.infer<typeof ProcessOpenFilesSchema>
export type ProcessPortEntry = z.infer<typeof ProcessPortEntrySchema>
export type ProcessPorts = z.infer<typeof ProcessPortsSchema>
export type ProcessContainer = z.infer<typeof ProcessContainerSchema>
export type ProcessService = z.infer<typeof ProcessServiceSchema>
export type ProcessDetails = z.infer<typeof ProcessDetailsSchema>
export type ProcessDetailsJob = z.infer<typeof ProcessDetailsJobSchema>
