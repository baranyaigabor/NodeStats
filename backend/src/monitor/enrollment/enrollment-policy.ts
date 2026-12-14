import { z } from 'zod'
import {
    ENROLLMENT_DEFAULT_TTL_MINUTES,
    ENROLLMENT_MAX_TTL_MINUTES,
    ENROLLMENT_MIN_TTL_MINUTES,
} from '@fullstack-starter/shared'

const MS_PER_MINUTE = 60_000

/** Hard ceiling for the configurable maximum lifetime: one day. */
export const ENROLLMENT_MAX_TTL_CEILING_MINUTES = 1_440

/** Redeem attempts one client address may make per rate limit window. */
export const ENROLLMENT_REDEEM_ATTEMPTS_PER_WINDOW = 10

/** How long a closed enrollment row is kept for the audit view before the next creation prunes it. */
export const ENROLLMENT_RETAIN_CLOSED_MS = 24 * 60 * MS_PER_MINUTE

/** Closed rows one creation prunes at most, so the cleanup stays bounded. */
export const ENROLLMENT_PRUNE_BATCH = 100

const EnrollmentEnvironmentSchema = z.object({
    NODESTATS_ENROLLMENT_TTL_MINUTES: z.coerce
        .number()
        .int()
        .min(ENROLLMENT_MIN_TTL_MINUTES)
        .max(ENROLLMENT_MAX_TTL_CEILING_MINUTES)
        .default(ENROLLMENT_DEFAULT_TTL_MINUTES),
    NODESTATS_ENROLLMENT_MAX_TTL_MINUTES: z.coerce
        .number()
        .int()
        .min(ENROLLMENT_MIN_TTL_MINUTES)
        .max(ENROLLMENT_MAX_TTL_CEILING_MINUTES)
        .default(ENROLLMENT_MAX_TTL_MINUTES),
})

/** Lifetimes of an enrollment in minutes. */
export interface EnrollmentPolicy {
    defaultTtlMinutes: number
    maxTtlMinutes: number
}

/**
 * Reads the enrollment lifetimes from environment variables.
 *
 * `NODESTATS_ENROLLMENT_TTL_MINUTES` (default 15) is used when a request names no lifetime,
 * `NODESTATS_ENROLLMENT_MAX_TTL_MINUTES` (default 60, at most 1440) bounds what a request may ask for.
 * Empty values use the default.
 * @throws Error naming the offending variable when a value is outside its range or the default exceeds the maximum.
 */
export function enrollmentPolicyFromEnvironment(environment: NodeJS.ProcessEnv): EnrollmentPolicy {
    const supplied = Object.fromEntries(
        Object.entries(environment).filter(([key, value]) => key.startsWith('NODESTATS_ENROLLMENT_') && value),
    )
    const parsed = EnrollmentEnvironmentSchema.safeParse(supplied)
    if (!parsed.success) {
        const issue = parsed.error.issues[0]
        throw new Error(`Invalid ${String(issue.path[0])}: ${issue.message}`)
    }
    const defaultTtlMinutes = parsed.data.NODESTATS_ENROLLMENT_TTL_MINUTES
    const maxTtlMinutes = parsed.data.NODESTATS_ENROLLMENT_MAX_TTL_MINUTES
    if (defaultTtlMinutes > maxTtlMinutes) {
        throw new Error(
            'Invalid NODESTATS_ENROLLMENT_TTL_MINUTES: it cannot exceed NODESTATS_ENROLLMENT_MAX_TTL_MINUTES',
        )
    }
    return { defaultTtlMinutes, maxTtlMinutes }
}

/**
 * Picks the lifetime of a new enrollment in minutes.
 * @throws RangeError when the requested lifetime exceeds the configured maximum.
 */
export function resolveTtlMinutes(policy: EnrollmentPolicy, requested: number | undefined): number {
    const minutes = requested ?? policy.defaultTtlMinutes
    if (minutes > policy.maxTtlMinutes) {
        throw new RangeError(`The lifetime cannot exceed ${policy.maxTtlMinutes} minutes`)
    }
    return minutes
}

/** The instant an enrollment created at `now` stops being redeemable. */
export function expiryFrom(now: Date, ttlMinutes: number): Date {
    return new Date(now.getTime() + ttlMinutes * MS_PER_MINUTE)
}
