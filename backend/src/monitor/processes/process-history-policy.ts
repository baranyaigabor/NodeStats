import {
    PROCESS_HISTORY_DEFAULT_DAYS,
    PROCESS_HISTORY_MAX_DAYS,
    PROCESS_HISTORY_MIN_DAYS,
} from '@fullstack-starter/shared'
import { z } from 'zod'

const ProcessHistoryDaysSchema = z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.coerce
        .number()
        .int()
        .min(PROCESS_HISTORY_MIN_DAYS)
        .max(PROCESS_HISTORY_MAX_DAYS)
        .default(PROCESS_HISTORY_DEFAULT_DAYS),
)

/**
 * Reads `NODESTATS_PROCESS_HISTORY_DAYS` (integer 1..30, default 7).
 * Empty strings fall back to the default; out-of-range values throw.
 */
export function processHistoryDaysFromEnvironment(environment: NodeJS.ProcessEnv = process.env): number {
    const parsed = ProcessHistoryDaysSchema.safeParse(environment.NODESTATS_PROCESS_HISTORY_DAYS)
    if (!parsed.success) {
        const message = parsed.error.issues[0]?.message ?? 'must be an integer between 1 and 30'
        throw new Error(`Invalid NODESTATS_PROCESS_HISTORY_DAYS: ${message}`)
    }
    return parsed.data
}
