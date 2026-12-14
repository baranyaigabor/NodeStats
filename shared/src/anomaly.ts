import { z } from 'zod'
import { MEMORY_GROWTH_ALERT_RULE_PREFIX, alertNoDataBehaviorSchema } from './alerts.js'
import { MonitorTaskProcessSchema } from './monitor-tasks.js'

const BYTES_PER_UNIT = 1024
const BYTES_PER_MEBIBYTE = BYTES_PER_UNIT ** 2
const BYTES_PER_GIBIBYTE = BYTES_PER_UNIT ** 3
const BYTE_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB'] as const
const SECONDS_PER_MINUTE = 60
const SECONDS_PER_HOUR = 3600
const timestamp = z.iso.datetime({ offset: true })

/** Bounds an account may choose for the memory growth rule. */
export const MEMORY_GROWTH_LIMITS = {
    windowHours: { min: 1, max: 48 },
    minRSquared: { min: 0.5, max: 0.99 },
    minGrowthBytesPerHour: { min: BYTES_PER_MEBIBYTE, max: 100 * BYTES_PER_GIBIBYTE },
    minSamples: { min: 10, max: 5000 },
    minCoverage: { min: 0.5, max: 1 },
    confirmMinutes: { min: 0, max: 180 },
} as const

/** Defaults of the memory growth rule: a six hour window and a fit quality above 0.85 as the plan prescribes. */
export const MEMORY_GROWTH_DEFAULTS = {
    enabled: false,
    windowHours: 6,
    minRSquared: 0.85,
    minGrowthBytesPerHour: 50 * BYTES_PER_MEBIBYTE,
    minSamples: 60,
    minCoverage: 0.8,
    confirmMinutes: 15,
    noData: 'keep',
} as const

/** Most workloads and processes of one node that keep a memory history. */
export const MEMORY_SUBJECTS_PER_NODE_LIMIT = 64

/** Most processes an account can watch explicitly. */
export const MEMORY_PROCESS_WATCH_LIMIT = 20

/** Most points a trend line of one suspect carries. */
export const MEMORY_TREND_POINT_LIMIT = 96

/** Most suspects one response lists. */
export const MEMORY_SUSPECT_LIMIT = 100

const ranged = (limits: { readonly min: number; readonly max: number }) => z.number().min(limits.min).max(limits.max)
const integer = (limits: { readonly min: number; readonly max: number }) => ranged(limits).int()

export const memoryGrowthConfigSchema = z.object({
    enabled: z.boolean(),
    windowHours: integer(MEMORY_GROWTH_LIMITS.windowHours),
    minRSquared: ranged(MEMORY_GROWTH_LIMITS.minRSquared),
    minGrowthBytesPerHour: integer(MEMORY_GROWTH_LIMITS.minGrowthBytesPerHour),
    minSamples: integer(MEMORY_GROWTH_LIMITS.minSamples),
    minCoverage: ranged(MEMORY_GROWTH_LIMITS.minCoverage),
    confirmMinutes: integer(MEMORY_GROWTH_LIMITS.confirmMinutes),
    noData: alertNoDataBehaviorSchema,
})
export type MemoryGrowthConfig = z.infer<typeof memoryGrowthConfigSchema>

export const memoryGrowthConfigInputSchema = memoryGrowthConfigSchema.partial().strict()
export type MemoryGrowthConfigInput = z.infer<typeof memoryGrowthConfigInputSchema>

export const MEMORY_SUBJECT_KINDS = ['workload', 'process'] as const
export const memorySubjectKindSchema = z.enum(MEMORY_SUBJECT_KINDS)
export type MemorySubjectKind = z.infer<typeof memorySubjectKindSchema>

export const memorySubjectSchema = z.object({
    kind: memorySubjectKindSchema,
    id: z.string().min(1).max(192),
    name: z.string().min(1).max(160),
})
export type MemorySubject = z.infer<typeof memorySubjectSchema>

/** Quality of a regression over one window. Every field is measured, none is estimated from missing data. */
export const memoryGrowthFitSchema = z.object({
    growthBytesPerHour: z.number(),
    windowSeconds: z.number().int().positive(),
    rSquared: z.number().min(0).max(1),
    samples: z.number().int().nonnegative(),
    coverage: z.number().min(0).max(1),
    latestBytes: z.number().nonnegative(),
    from: timestamp,
    to: timestamp,
})
export type MemoryGrowthFit = z.infer<typeof memoryGrowthFitSchema>

export const memoryTrendPointSchema = z.object({ at: timestamp, bytes: z.number().nonnegative() })
export type MemoryTrendPoint = z.infer<typeof memoryTrendPointSchema>

export const memoryGrowthSuspectSchema = z.object({
    nodeId: z.uuid(),
    nodeName: z.string(),
    subject: memorySubjectSchema,
    fit: memoryGrowthFitSchema,
    trend: z.array(memoryTrendPointSchema).max(MEMORY_TREND_POINT_LIMIT),
})
export type MemoryGrowthSuspect = z.infer<typeof memoryGrowthSuspectSchema>

export const memoryGrowthSuspectsSchema = z.object({
    suspects: z.array(memoryGrowthSuspectSchema).max(MEMORY_SUSPECT_LIMIT),
    config: memoryGrowthConfigSchema,
    now: timestamp,
})
export type MemoryGrowthSuspects = z.infer<typeof memoryGrowthSuspectsSchema>

export const memorySuspectsQuerySchema = z.object({ nodeId: z.uuid().optional() })

export const processWatchSchema = z.object({
    id: z.uuid(),
    nodeId: z.uuid(),
    processName: z.string().min(1).max(120),
    createdAt: timestamp,
})
export type ProcessWatch = z.infer<typeof processWatchSchema>

export const processWatchInputSchema = z.strictObject({
    nodeId: z.uuid(),
    processName: z.string().trim().min(1).max(120),
})
export type ProcessWatchInput = z.infer<typeof processWatchInputSchema>

export const processWatchListSchema = z.object({
    watches: z.array(processWatchSchema).max(MEMORY_PROCESS_WATCH_LIMIT),
})

const PROCESS_SAMPLE_LIMIT = 200

/**
 * The partial process snapshot the agent attaches to a sample. It is a view of the busiest processes, so a process
 * that is missing from it is unknown and never gone.
 */
export const processSampleSectionSchema = z.object({
    partial: z.boolean().optional(),
    processes: z
        .array(MonitorTaskProcessSchema.pick({ pid: true, started: true, name: true, memory: true }))
        .max(PROCESS_SAMPLE_LIMIT),
})
export type ProcessSampleSection = z.infer<typeof processSampleSectionSchema>

/**
 * Builds the alert rule key of a memory history subject.
 * @param subjectId Stable subject id such as `workload.docker.<id>` or `process.<name>`.
 */
export function memoryGrowthRuleKey(subjectId: string): string {
    return MEMORY_GROWTH_ALERT_RULE_PREFIX + subjectId
}

/**
 * Structured facts attached to a memory growth alert event so a receiver does not parse the text.
 */
export const memoryGrowthAlertDataSchema = z.object({
    kind: z.literal('memory_growth'),
    subject: memorySubjectSchema,
    growthBytesPerHour: z.number(),
    windowSeconds: z.number().int().positive(),
    rSquared: z.number().min(0).max(1),
    samples: z.number().int().nonnegative(),
    coverage: z.number().min(0).max(1),
})
export type MemoryGrowthAlertData = z.infer<typeof memoryGrowthAlertDataSchema>

/**
 * Formats a byte count or a signed byte rate with binary units, for example `120.0 MiB`.
 * @param bytes Number of bytes, negative for a shrinking series.
 */
export function formatMemoryBytes(bytes: number): string {
    const sign = bytes < 0 ? '-' : ''
    let value = Math.abs(bytes)
    let unit = 0
    while (value >= BYTES_PER_UNIT && unit < BYTE_UNITS.length - 1) {
        value /= BYTES_PER_UNIT
        unit++
    }
    return sign + (unit === 0 ? String(Math.round(value)) : value.toFixed(1)) + ' ' + BYTE_UNITS[unit]
}

/**
 * Formats the length of a regression window in whole hours, or in minutes when it is shorter than an hour.
 * @param seconds Window length in seconds.
 */
export function formatMemoryWindow(seconds: number): string {
    return seconds >= SECONDS_PER_HOUR
        ? Math.round(seconds / SECONDS_PER_HOUR) + ' h'
        : Math.max(1, Math.round(seconds / SECONDS_PER_MINUTE)) + ' min'
}
