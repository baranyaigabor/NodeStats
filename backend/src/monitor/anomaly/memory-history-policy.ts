import { MEMORY_SUBJECTS_PER_NODE_LIMIT } from '@fullstack-starter/shared'
import { z } from 'zod'

const MS_PER_HOUR = 3_600_000
const MS_PER_SECOND = 1000

/** Lowest and highest number of hours a memory history is kept, and its default. */
export const MEMORY_RETENTION_HOURS = { min: 6, max: 168, default: 24 } as const

/** Lowest and highest spacing of the stored points in seconds, and its default. */
export const MEMORY_SAMPLE_SECONDS = { min: 30, max: 600, default: 60 } as const

/** Lowest and highest cap on the points of one series, and its default. */
export const MEMORY_MAX_POINTS = { min: 100, max: 20_000, default: 2000 } as const

/** Lowest and highest cap on the series of one node, and its default. */
export const MEMORY_SUBJECT_CAP = { min: 8, max: 256, default: MEMORY_SUBJECTS_PER_NODE_LIMIT } as const

const EnvironmentSchema = z.object({
    NODESTATS_ANOMALY_RETENTION_HOURS: z.coerce
        .number()
        .int()
        .min(MEMORY_RETENTION_HOURS.min)
        .max(MEMORY_RETENTION_HOURS.max)
        .default(MEMORY_RETENTION_HOURS.default),
    NODESTATS_ANOMALY_SAMPLE_SECONDS: z.coerce
        .number()
        .int()
        .min(MEMORY_SAMPLE_SECONDS.min)
        .max(MEMORY_SAMPLE_SECONDS.max)
        .default(MEMORY_SAMPLE_SECONDS.default),
    NODESTATS_ANOMALY_MAX_POINTS: z.coerce
        .number()
        .int()
        .min(MEMORY_MAX_POINTS.min)
        .max(MEMORY_MAX_POINTS.max)
        .default(MEMORY_MAX_POINTS.default),
    NODESTATS_ANOMALY_SUBJECTS_PER_NODE: z.coerce
        .number()
        .int()
        .min(MEMORY_SUBJECT_CAP.min)
        .max(MEMORY_SUBJECT_CAP.max)
        .default(MEMORY_SUBJECT_CAP.default),
})

/** How much memory history is stored: how long, how densely and how many series. */
export interface MemoryHistoryPolicy {
    retentionMs: number
    sampleIntervalMs: number
    maxPointsPerSubject: number
    maxSubjectsPerNode: number
}

/**
 * Reads the memory history limits from environment variables.
 *
 * `NODESTATS_ANOMALY_RETENTION_HOURS` (6 to 168, default 24), `NODESTATS_ANOMALY_SAMPLE_SECONDS` (30 to 600,
 * default 60), `NODESTATS_ANOMALY_MAX_POINTS` (100 to 20000, default 2000) and `NODESTATS_ANOMALY_SUBJECTS_PER_NODE`
 * (8 to 256, default 64). Empty values use the default.
 * @param environment Process environment.
 * @throws Error naming the offending variable when a value is outside its range or the cap cannot hold the retention.
 */
export function memoryHistoryPolicyFromEnvironment(environment: NodeJS.ProcessEnv): MemoryHistoryPolicy {
    const supplied = Object.fromEntries(
        Object.entries(environment).filter(([key, value]) => key.startsWith('NODESTATS_ANOMALY_') && value),
    )
    const parsed = EnvironmentSchema.safeParse(supplied)
    if (!parsed.success) {
        const issue = parsed.error.issues[0]
        throw new Error(`Invalid ${String(issue.path[0])}: ${issue.message}`)
    }
    const policy: MemoryHistoryPolicy = {
        retentionMs: parsed.data.NODESTATS_ANOMALY_RETENTION_HOURS * MS_PER_HOUR,
        sampleIntervalMs: parsed.data.NODESTATS_ANOMALY_SAMPLE_SECONDS * MS_PER_SECOND,
        maxPointsPerSubject: parsed.data.NODESTATS_ANOMALY_MAX_POINTS,
        maxSubjectsPerNode: parsed.data.NODESTATS_ANOMALY_SUBJECTS_PER_NODE,
    }
    if (policy.retentionMs / policy.sampleIntervalMs > policy.maxPointsPerSubject)
        throw new Error('Invalid NODESTATS_ANOMALY_MAX_POINTS: it cannot hold the retention at this sample spacing.')
    return policy
}

/**
 * Tells whether the retention can hold a regression window.
 * @param policy Memory history limits.
 * @param windowHours Window of the rule in hours.
 */
export function retentionCoversWindow(policy: MemoryHistoryPolicy, windowHours: number): boolean {
    return windowHours * MS_PER_HOUR <= policy.retentionMs
}

/**
 * Aligns an instant to the start of its storage bucket.
 * @param ms Epoch milliseconds.
 * @param policy Memory history limits.
 */
export function bucketStart(ms: number, policy: Pick<MemoryHistoryPolicy, 'sampleIntervalMs'>): number {
    return Math.floor(ms / policy.sampleIntervalMs) * policy.sampleIntervalMs
}
