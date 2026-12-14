import { z } from 'zod'
import { HOUR_BUCKET_MS, MINUTE_BUCKET_MS, bucketStartMs } from './bucket-stats.js'

const MS_PER_DAY = 86_400_000

/** Lowest allowed length of the hot (raw) window in minutes. */
export const RAW_RETENTION_MINUTES_MIN = 15

/** Highest allowed length of the hot (raw) window in minutes. */
export const RAW_RETENTION_MINUTES_MAX = 60

/** Default length of the hot (raw) window in minutes. */
export const RAW_RETENTION_MINUTES_DEFAULT = 60

/** Default number of days that 1 minute buckets are kept. */
export const MINUTE_RETENTION_DAYS_DEFAULT = 7

/** Highest number of days that 1 minute buckets may be kept. */
export const MINUTE_RETENTION_DAYS_MAX = 30

/** Lowest allowed number of days that 1 hour buckets are kept, and its default. */
export const HOUR_RETENTION_DAYS_MIN = 90

/** Highest number of days that 1 hour buckets may be kept. */
export const HOUR_RETENTION_DAYS_MAX = 730

const RetentionEnvironmentSchema = z.object({
    NODESTATS_RETENTION_RAW_MINUTES: z.coerce
        .number()
        .int()
        .min(RAW_RETENTION_MINUTES_MIN)
        .max(RAW_RETENTION_MINUTES_MAX)
        .default(RAW_RETENTION_MINUTES_DEFAULT),
    NODESTATS_RETENTION_MINUTE_DAYS: z.coerce
        .number()
        .int()
        .min(1)
        .max(MINUTE_RETENTION_DAYS_MAX)
        .default(MINUTE_RETENTION_DAYS_DEFAULT),
    NODESTATS_RETENTION_HOUR_DAYS: z.coerce
        .number()
        .int()
        .min(HOUR_RETENTION_DAYS_MIN)
        .max(HOUR_RETENTION_DAYS_MAX)
        .default(HOUR_RETENTION_DAYS_MIN),
})

/** How long each time series tier keeps its data, in milliseconds. */
export interface RetentionPolicy {
    rawMs: number
    minuteMs: number
    hourMs: number
}

/** Boundaries below which each tier hands its data to the next one at a given instant. */
export interface TierCutoffs {
    rawToMinute: Date
    minuteToHour: Date
    hourExpiry: Date
}

/**
 * Reads the retention windows from environment variables.
 *
 * `NODESTATS_RETENTION_RAW_MINUTES` (15 to 60, default 60), `NODESTATS_RETENTION_MINUTE_DAYS` (1 to 30,
 * default 7) and `NODESTATS_RETENTION_HOUR_DAYS` (90 to 730, default 90). Empty values use the default.
 * @throws Error naming the offending variable when a value is outside its range.
 */
export function retentionPolicyFromEnvironment(environment: NodeJS.ProcessEnv): RetentionPolicy {
    const supplied = Object.fromEntries(
        Object.entries(environment).filter(([key, value]) => key.startsWith('NODESTATS_RETENTION_') && value),
    )
    const parsed = RetentionEnvironmentSchema.safeParse(supplied)
    if (!parsed.success) {
        const issue = parsed.error.issues[0]
        throw new Error(`Invalid ${String(issue.path[0])}: ${issue.message}`)
    }
    return {
        rawMs: parsed.data.NODESTATS_RETENTION_RAW_MINUTES * MINUTE_BUCKET_MS,
        minuteMs: parsed.data.NODESTATS_RETENTION_MINUTE_DAYS * MS_PER_DAY,
        hourMs: parsed.data.NODESTATS_RETENTION_HOUR_DAYS * MS_PER_DAY,
    }
}

/** Boundaries between the tiers at the given instant, aligned so that no bucket straddles a boundary. */
export function tierCutoffs(policy: RetentionPolicy, nowMs: number): TierCutoffs {
    return {
        rawToMinute: new Date(bucketStartMs(nowMs - policy.rawMs, MINUTE_BUCKET_MS)),
        minuteToHour: new Date(bucketStartMs(nowMs - policy.minuteMs, HOUR_BUCKET_MS)),
        hourExpiry: new Date(bucketStartMs(nowMs - policy.hourMs, HOUR_BUCKET_MS)),
    }
}
