import { z } from 'zod'
import { MonitorTaskListSchema, MonitorTaskPlatformSchema, MonitorTaskReportSchema } from './monitor-tasks.js'
import { WorkloadReportSchema } from './monitor-workload-actions.js'
import { NodeCapabilityStatusSchema } from './monitor-capabilities.js'
import { SectionMetaMapSchema } from './monitor-sections.js'
import { sampleSectionFields } from './sample-sections.js'

const name = z.string().trim().min(1).max(160)
export const MonitorIdentitySchema = z.object({
    name,
    platform: z.string().trim().min(1).max(80),
    workload: z.string().max(512).nullish(),
    hostname: name.nullish(),
    arch: name.nullish(),
    osVersion: name.nullish(),
})
export const MonitorMetricSchema = z.object({
    key: z
        .string()
        .min(1)
        .max(220)
        .regex(/^[a-zA-Z0-9_.:-]+$/),
    label: name,
    unit: z.string().max(32),
    value: z.number().min(-1e50).max(1e50).nullable(),
    group: z.enum(['cpu', 'gpu', 'memory', 'power', 'temperature', 'storage', 'network', 'system']),
    reason: z.string().max(512).optional(),
    scope: z.string().max(256).optional(),
    composeProject: name.optional(),
    composeService: name.optional(),
})
export const MonitorBacklogStatusSchema = z.object({
    pendingSegments: z.number().int().min(0),
    pendingSamples: z.number().int().min(0),
    oldestAt: z.iso.datetime({ offset: true }).optional(),
    uploading: z.boolean().optional(),
})
export const MonitorSampleSchema = z
    .looseObject({
        at: z.iso.datetime({ offset: true }),
        metrics: z.array(MonitorMetricSchema).min(1).max(4096),
        desktopApp: z.boolean().optional(),
        tasks: MonitorTaskReportSchema.optional(),
        taskList: MonitorTaskListSchema.optional().catch(undefined),
        workloadControl: WorkloadReportSchema.optional(),
        backlog: MonitorBacklogStatusSchema.optional(),
        ...sampleSectionFields,
        sections: SectionMetaMapSchema,
    })
    .refine(({ metrics }) => new Set(metrics.map((metric) => metric.key)).size === metrics.length, {
        message: 'Metric keys must be unique in a sample',
    })
export const MONITOR_BACKFILL_MAX_SAMPLES = 60
export const MONITOR_BACKFILL_MAX_AGE_MS = 86_400_000
export const MONITOR_BACKFILL_MAX_FUTURE_MS = 60_000
export const MonitorBackfillSampleSchema = z
    .object({
        at: z.iso.datetime({ offset: true }),
        metrics: z.array(MonitorMetricSchema).min(1).max(4096),
    })
    .strict()
    .refine(({ metrics }) => new Set(metrics.map((metric) => metric.key)).size === metrics.length, {
        message: 'Metric keys must be unique in a sample',
    })
export const MonitorBackfillRequestSchema = z
    .object({
        segmentId: z
            .string()
            .min(1)
            .max(128)
            .regex(/^[a-zA-Z0-9_-]+$/),
        samples: z.array(MonitorBackfillSampleSchema).min(1).max(MONITOR_BACKFILL_MAX_SAMPLES),
    })
    .strict()
export const MonitorBackfillResultSchema = z.object({
    status: z.enum(['accepted', 'duplicate']),
    stored: z.number().int().min(0),
    duplicate: z.number().int().min(0),
    rejected: z.number().int().min(0),
})
export const MonitorBackfillWindowSchema = z.object({
    from: z.iso.datetime({ offset: true }),
    to: z.iso.datetime({ offset: true }),
    samples: z.number().int().min(1),
})
export const MONITOR_BACKFILL_MERGE_GAP_MS = 10 * 60_000
export type MonitorIdentity = z.infer<typeof MonitorIdentitySchema>
export type MonitorMetric = z.infer<typeof MonitorMetricSchema>
export type MonitorBacklogStatus = z.infer<typeof MonitorBacklogStatusSchema>
export type MonitorSample = z.infer<typeof MonitorSampleSchema>
export type MonitorBackfillSample = z.infer<typeof MonitorBackfillSampleSchema>
export type MonitorBackfillRequest = z.infer<typeof MonitorBackfillRequestSchema>
export type MonitorBackfillResult = z.infer<typeof MonitorBackfillResultSchema>
export type MonitorBackfillWindow = z.infer<typeof MonitorBackfillWindowSchema>

/**
 * Merges overlapping, contiguous, or nearby backfilled delivery windows into sorted non-overlapping ranges.
 */
export function mergeBackfillWindows(
    windows: readonly MonitorBackfillWindow[],
    maxGapMs = MONITOR_BACKFILL_MERGE_GAP_MS,
): MonitorBackfillWindow[] {
    const parsed = windows
        .map((window) => ({
            fromMs: Date.parse(window.from),
            toMs: Date.parse(window.to),
            samples: window.samples,
        }))
        .filter(
            (window) =>
                Number.isFinite(window.fromMs) &&
                Number.isFinite(window.toMs) &&
                window.toMs >= window.fromMs &&
                window.samples > 0,
        )
        .sort((a, b) => a.fromMs - b.fromMs || a.toMs - b.toMs)
    if (parsed.length === 0) return []
    const merged: Array<{ fromMs: number; toMs: number; samples: number }> = [parsed[0]]
    for (let i = 1; i < parsed.length; i++) {
        const current = parsed[i]
        const previous = merged[merged.length - 1]
        if (current.fromMs <= previous.toMs + maxGapMs) {
            previous.toMs = Math.max(previous.toMs, current.toMs)
            previous.samples += current.samples
        } else {
            merged.push(current)
        }
    }
    return merged.map(({ fromMs, toMs, samples }) => ({
        from: new Date(fromMs).toISOString(),
        to: new Date(toMs).toISOString(),
        samples,
    }))
}
export const MONITOR_REFRESH_MIN_MS = 10
export const MONITOR_REFRESH_MAX_MS = 60_000
export const MONITOR_REFRESH_DEFAULT_MS = 2_000
export const MONITOR_REFRESH_LOCAL_DEFAULT_MS = 1_000
export const MonitorRefreshIntervalSchema = z.number().int().min(MONITOR_REFRESH_MIN_MS).max(MONITOR_REFRESH_MAX_MS)
export function formatRefreshInterval(ms: number): string {
    const clamped = Math.max(MONITOR_REFRESH_MIN_MS, Math.min(MONITOR_REFRESH_MAX_MS, Math.round(ms)))
    return `${Number((clamped / 1000).toFixed(2))}s`
}
export function nodeOnlineTimeoutMs(refreshIntervalMs?: number | null): number {
    return Math.max(16_000, (refreshIntervalMs ?? MONITOR_REFRESH_DEFAULT_MS) * 3 + 6_000)
}
const timestamp = z.iso.datetime({ offset: true })
const position = z.number().int().min(0).max(2147483646)
export const MonitorFolderSchema = z.object({ id: z.uuid(), name, position })
export const MonitorFolderPatchSchema = z.object({ name: name.optional(), position: position.optional() }).strict()
export const MonitorNodePatchSchema = MonitorFolderPatchSchema.extend({
    folderId: z.uuid().nullable().optional(),
    refreshIntervalMs: MonitorRefreshIntervalSchema.nullable().optional(),
})
const summaryReading = z.object({ value: z.number(), unit: z.string().max(32) }).nullable()
export const monitorWorkloadMarker = /^(workload[.](docker|kubernetes|vm)[.][a-f0-9]{1,132})[.]present$/
export const monitorWorkloadControl = /^(workload[.](docker|kubernetes)[.][a-f0-9]{12,64})[.]control$/
export const monitorWorkloadStorage = /^(workload[.](docker|kubernetes)[.][a-f0-9]{1,132})[.]storage[.](used|capacity)$/
export const MonitorWorkloadLevelSchema = z.enum([
    'Docker runtime',
    'Docker Compose project',
    'Docker service',
    'Kubernetes cluster',
    'Kubernetes namespace',
    'Kubernetes service',
    'Kubernetes container',
])
export const MonitorWorkloadSchema = z.object({
    id: z.string(),
    kind: z.enum(['docker', 'kubernetes', 'vm']),
    name,
    running: z.boolean(),
    stateKnown: z.boolean().optional(),
    deployment: z.boolean().optional(),
    control: z.boolean().optional(),
    level: MonitorWorkloadLevelSchema.optional(),
    composeProject: name.optional(),
    composeService: name.optional(),
    storageUsedBytes: z.number().nonnegative().optional(),
    storageCapacityBytes: z.number().positive().optional(),
})
export type MonitorWorkload = z.infer<typeof MonitorWorkloadSchema>
export function monitorWorkloads(metrics: readonly MonitorMetric[]): MonitorWorkload[] {
    const storage = new Map<string, number>()
    const controls = new Set<string>()
    for (const { key, unit, value } of metrics) {
        if (monitorWorkloadControl.test(key) && value === 1) controls.add(key)
        if (unit === 'B' && value != null && Number.isFinite(value) && value >= 0 && monitorWorkloadStorage.test(key)) {
            storage.set(key, value)
        }
    }
    const workloads: MonitorWorkload[] = []
    for (const metric of metrics) {
        const match = monitorWorkloadMarker.exec(metric.key)
        if (!match) continue
        const used = storage.get(match[1] + '.storage.used')
        const capacity = storage.get(match[1] + '.storage.capacity')
        const level = MonitorWorkloadLevelSchema.safeParse(metric.scope).data
        workloads.push({
            id: match[1],
            kind: match[2] as MonitorWorkload['kind'],
            name: metric.label,
            running: metric.value === 1,
            ...(metric.value !== 0 && metric.value !== 1 ? { stateKnown: false } : {}),
            ...(level ? { level } : {}),
            ...(controls.has(match[1] + '.control') ? { control: true } : {}),
            ...(metric.scope === 'Kubernetes deployment' ? { deployment: true } : {}),
            ...(match[2] === 'docker' && metric.composeProject ? { composeProject: metric.composeProject } : {}),
            ...(match[2] === 'docker' && metric.composeService ? { composeService: metric.composeService } : {}),
            ...(used !== undefined ? { storageUsedBytes: used } : {}),
            ...(capacity !== undefined && capacity > 0 ? { storageCapacityBytes: capacity } : {}),
        })
    }
    return workloads
}
export const MonitorNodeSchema = MonitorIdentitySchema.extend({
    id: z.uuid(),
    folderId: z.uuid().nullable(),
    position,
    refreshIntervalMs: MonitorRefreshIntervalSchema.nullable().optional(),
    lastSeen: timestamp.nullable(),
    sampleAt: timestamp.nullable().optional(),
    desktopApp: z.boolean().optional(),
    backlog: MonitorBacklogStatusSchema.optional(),
    capabilities: NodeCapabilityStatusSchema.optional(),
    workloads: z.array(MonitorWorkloadSchema).optional(),
    utilization: z
        .object({
            cpu: z.number().nullable(),
            gpu: z.number().nullable(),
            memory: z.number().nullable(),
        })
        .optional(),
    readings: z
        .object({
            power: summaryReading,
            temperature: summaryReading,
            storage: summaryReading,
            network: summaryReading,
            upload: summaryReading.optional(),
            download: summaryReading.optional(),
            system: summaryReading,
        })
        .optional(),
})
export function supportsTaskManager(
    node: Pick<z.infer<typeof MonitorNodeSchema>, 'platform' | 'workload' | 'desktopApp'>,
    local = false,
): boolean {
    return (
        (local || node.desktopApp === true) &&
        !node.workload &&
        MonitorTaskPlatformSchema.safeParse(node.platform).success
    )
}
export const MonitorTreeSchema = z.object({ nodes: z.array(MonitorNodeSchema), folders: z.array(MonitorFolderSchema) })
export const MonitorLiveSchema = z.object({
    at: timestamp.nullable(),
    metrics: z.array(MonitorMetricSchema),
    refreshIntervalMs: MonitorRefreshIntervalSchema.nullable().optional(),
    backlog: MonitorBacklogStatusSchema.optional(),
})
export const MonitorTierSchema = z.enum(['raw', 'minute', 'hour'])
export const MonitorGapSchema = z.object({ from: timestamp, to: timestamp })
export const MonitorPointSchema = z.object({
    at: timestamp,
    value: z.number(),
    min: z.number(),
    max: z.number(),
    p95: z.number().optional(),
    p95Missing: z.boolean().optional(),
})
const historyBounds = { from: timestamp, to: timestamp }
export const MonitorHistorySchema = z.object({
    ...historyBounds,
    resolutionSeconds: z.number(),
    tier: MonitorTierSchema.optional(),
    gaps: z.array(MonitorGapSchema).optional(),
    backfilled: z.array(MonitorBackfillWindowSchema).optional(),
    points: z.array(MonitorPointSchema),
})
export const MonitorSeriesSchema = z.object({
    ...historyBounds,
    resolutionSeconds: z.number(),
    tier: MonitorTierSchema.optional(),
    gaps: z.record(z.string(), z.array(MonitorGapSchema)).optional(),
    backfilled: z.array(MonitorBackfillWindowSchema).optional(),
    series: z.record(z.string(), z.array(MonitorPointSchema)),
})
export const monitorRangeLimit = 90 * 86_400
const rangePattern = /^([1-9]\d{0,6})([smhdw])$/
const timeUnits = { s: 1, m: 60, h: 3600, d: 86_400, w: 604_800 } as const
export function monitorRangeSeconds(range: string) {
    const match = rangePattern.exec(range)
    return match ? Number(match[1]) * timeUnits[match[2] as keyof typeof timeUnits] : 0
}
export const MonitorRangeSchema = z
    .string()
    .regex(rangePattern)
    .refine((range) => {
        const seconds = monitorRangeSeconds(range)
        return seconds >= 10 && seconds <= monitorRangeLimit
    }, 'Choose a relative range from 10 seconds to 90 days.')
export const MonitorHistoryWindowSchema = z.object(historyBounds).refine(({ from, to }) => {
    const elapsed = Date.parse(to) - Date.parse(from)
    return elapsed > 0 && elapsed <= monitorRangeLimit * 1000
}, 'The end must follow the start and the range must be at most 90 days.')
export const MonitorHistoryQuerySchema = z
    .object({
        range: MonitorRangeSchema.optional(),
        from: historyBounds.from.optional(),
        to: historyBounds.to.optional(),
    })
    .transform(({ range, from, to }, ctx) => {
        if (from === undefined && to === undefined) return range ?? '15m'
        if (range === undefined) {
            const absolute = MonitorHistoryWindowSchema.safeParse({ from, to })
            if (absolute.success) return absolute.data
        }
        ctx.addIssue({ code: 'custom', message: 'Supply a relative range or both start and end times, up to 90 days.' })
        return z.NEVER
    })
export type MonitorHistoryRange = z.infer<typeof MonitorHistoryQuerySchema>
export type MonitorSeries = z.infer<typeof MonitorSeriesSchema>
export type MonitorTier = z.infer<typeof MonitorTierSchema>
export type MonitorGap = z.infer<typeof MonitorGapSchema>
export type MonitorNode = z.infer<typeof MonitorNodeSchema>
export type MonitorFolder = z.infer<typeof MonitorFolderSchema>
export type MonitorTree = z.infer<typeof MonitorTreeSchema>
export type MonitorLive = z.infer<typeof MonitorLiveSchema>

export type MonitorHostIdentity = {
    workload?: string | null
    hostname?: string | null
    platform: string
    arch?: string | null
}

export function normalizeMonitorPlatform(platform: string): string {
    const normalized = platform.trim().toLowerCase()
    return normalized === 'darwin' ? 'macos' : normalized === 'win32' ? 'windows' : normalized
}

export function normalizeMonitorArch(arch?: string | null): string | null {
    const normalized = arch?.trim().toLowerCase()
    if (!normalized) return null
    return normalized === 'arm64' ? 'aarch64' : normalized === 'x64' ? 'x86_64' : normalized
}

export function normalizeMonitorHostname(hostname?: string | null): string | null {
    const trimmed = hostname?.trim().toLowerCase().replace(/\.+$/, '')
    if (!trimmed || trimmed === 'localhost' || trimmed.endsWith('.localhost')) return null
    const stripped = trimmed.replace(/\.local$/, '')
    return stripped || null
}

export function sameMonitorHost(a: MonitorHostIdentity, b: MonitorHostIdentity): boolean {
    if (a.workload || b.workload) return false
    const hostA = normalizeMonitorHostname(a.hostname)
    const hostB = normalizeMonitorHostname(b.hostname)
    if (!hostA || hostA !== hostB) return false
    if (normalizeMonitorPlatform(a.platform) !== normalizeMonitorPlatform(b.platform)) return false
    const archA = normalizeMonitorArch(a.arch)
    const archB = normalizeMonitorArch(b.arch)
    return !archA || !archB || archA === archB
}

function lastSeenScore(lastSeen?: string | null): number {
    if (!lastSeen) return -1
    const parsed = Date.parse(lastSeen)
    return Number.isFinite(parsed) ? parsed : -1
}

function compareHostCandidates<T extends { id: string; lastSeen?: string | null; position?: number }>(
    a: { node: T; index: number },
    b: { node: T; index: number },
    preferredId?: string | null,
): number {
    const aPreferred = preferredId ? a.node.id === preferredId : false
    const bPreferred = preferredId ? b.node.id === preferredId : false
    if (aPreferred !== bPreferred) return aPreferred ? -1 : 1
    const aSeen = lastSeenScore(a.node.lastSeen)
    const bSeen = lastSeenScore(b.node.lastSeen)
    if (aSeen !== bSeen) return bSeen - aSeen
    const aPos = a.node.position ?? Number.MAX_SAFE_INTEGER
    const bPos = b.node.position ?? Number.MAX_SAFE_INTEGER
    if (aPos !== bPos) return aPos - bPos
    return a.index - b.index
}

export function deduplicateMonitorNodes<
    T extends MonitorHostIdentity & { id: string; lastSeen?: string | null; position?: number },
>(nodes: readonly T[], preferredId?: string | null): T[] {
    const groups: Array<Array<{ node: T; index: number }>> = []
    for (const [index, node] of nodes.entries()) {
        if (node.workload || !normalizeMonitorHostname(node.hostname)) {
            groups.push([{ node, index }])
            continue
        }
        const match = groups.find((group) => sameMonitorHost(group[0].node, node))
        if (match) match.push({ node, index })
        else groups.push([{ node, index }])
    }
    const kept = new Set<number>()
    for (const group of groups) {
        if (group.length === 1) {
            kept.add(group[0].index)
            continue
        }
        let best = group[0]
        for (const candidate of group.slice(1)) {
            if (compareHostCandidates(candidate, best, preferredId) < 0) best = candidate
        }
        kept.add(best.index)
    }
    return nodes.filter((_, index) => kept.has(index))
}
export type MonitorHistory = z.infer<typeof MonitorHistorySchema>
