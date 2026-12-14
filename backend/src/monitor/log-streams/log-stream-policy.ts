import {
    LOG_STREAM_DEFAULT_WINDOW_SECONDS,
    LOG_STREAM_MAX_CHUNK_RECORDS,
    LOG_STREAM_MAX_WINDOW_SECONDS,
    type LogStreamLimits,
} from '@fullstack-starter/shared'
import { z } from 'zod'

const MS_PER_SECOND = 1_000

/** Every limit and timing of the log streams. The environment can change the four limits that matter most. */
export interface LogStreamPolicy {
    /** Window a stream stays open when the browser does not ask for another one. */
    defaultWindowMs: number
    /** Longest window a browser may ask for. */
    maxWindowMs: number
    /** Open streams per account, counting streams without a connected browser. */
    maxStreamsPerAccount: number
    /** Open streams per node. */
    maxStreamsPerNode: number
    /** Connected browsers per stream. */
    maxSubscribersPerStream: number
    /** Sustained lines per second of one stream. */
    linesPerSecond: number
    /** Lines one stream may take at once after a quiet period. */
    lineBurst: number
    /** Sustained bytes per second of one stream. */
    bytesPerSecond: number
    /** Bytes one stream may take at once after a quiet period. */
    byteBurst: number
    /** Sustained lines per second over all streams of one account. */
    accountLinesPerSecond: number
    /** Lines all streams of one account may take at once. */
    accountLineBurst: number
    /** Longest line kept. Longer lines are cut and marked as truncated. */
    maxLineChars: number
    /** Time a line waits to be merged with the lines of the other sources. */
    mergeWindowMs: number
    /** Lines the merge window holds. Further lines are skipped and counted. */
    maxMergeRecords: number
    /** Events a stream keeps for browsers that reconnect. */
    ringEvents: number
    /** Bytes a stream keeps for browsers that reconnect. */
    ringBytes: number
    /** Unsent bytes of one browser connection after which that browser is dropped. */
    subscriberBacklogBytes: number
    /** Time a stream without a browser waits for one to resume before it closes. */
    resumeGraceMs: number
    /** Cadence of the merge, expiry and keep alive pass. */
    tickMs: number
    /** Cadence at which the permission of every stream is checked against the stored capability report. */
    revalidateMs: number
    /** Cadence of the keep alive event that keeps proxies from closing a quiet connection. */
    keepAliveMs: number
    /** Reconnect delay the browser is told to use. */
    retryMs: number
    /** Time a stream may stay without any line before it counts as idle and closes. `0` disables the check. */
    idleMs: number
}

/** Injection token of the {@link LogStreamPolicy}. */
export const LOG_STREAM_POLICY = Symbol('LOG_STREAM_POLICY')

/** The limits that fit a small server. */
export const DEFAULT_LOG_STREAM_POLICY: LogStreamPolicy = {
    defaultWindowMs: LOG_STREAM_DEFAULT_WINDOW_SECONDS * MS_PER_SECOND,
    maxWindowMs: LOG_STREAM_MAX_WINDOW_SECONDS * MS_PER_SECOND,
    maxStreamsPerAccount: 4,
    maxStreamsPerNode: 2,
    maxSubscribersPerStream: 3,
    linesPerSecond: 300,
    lineBurst: 600,
    bytesPerSecond: 131_072,
    byteBurst: 262_144,
    accountLinesPerSecond: 1_200,
    accountLineBurst: 2_400,
    maxLineChars: 4_096,
    mergeWindowMs: 250,
    maxMergeRecords: 2_000,
    ringEvents: 1_000,
    ringBytes: 524_288,
    subscriberBacklogBytes: 1_048_576,
    resumeGraceMs: 30_000,
    tickMs: 100,
    revalidateMs: 2_000,
    keepAliveMs: 15_000,
    retryMs: 3_000,
    idleMs: 0,
}

const EnvironmentSchema = z.object({
    NODESTATS_LOG_STREAM_MAX_WINDOW_SECONDS: z.coerce
        .number()
        .int()
        .min(1)
        .max(LOG_STREAM_MAX_WINDOW_SECONDS)
        .default(LOG_STREAM_MAX_WINDOW_SECONDS),
    NODESTATS_LOG_STREAM_PER_ACCOUNT: z.coerce.number().int().min(1).max(32).default(4),
    NODESTATS_LOG_STREAM_LINES_PER_SECOND: z.coerce.number().int().min(1).max(5_000).default(300),
    NODESTATS_LOG_STREAM_BYTES_PER_SECOND: z.coerce.number().int().min(1_024).max(8_388_608).default(131_072),
})

/**
 * Reads the log stream limits from the environment: `NODESTATS_LOG_STREAM_MAX_WINDOW_SECONDS`,
 * `NODESTATS_LOG_STREAM_PER_ACCOUNT`, `NODESTATS_LOG_STREAM_LINES_PER_SECOND` and
 * `NODESTATS_LOG_STREAM_BYTES_PER_SECOND`. Bursts and the account wide budget follow from them.
 *
 * @param environment The process environment.
 * @returns The validated policy.
 * @throws ZodError when a value is out of range or malformed.
 */
export function logStreamPolicyFromEnvironment(environment: NodeJS.ProcessEnv): LogStreamPolicy {
    const values = EnvironmentSchema.parse(environment)
    const lines = values.NODESTATS_LOG_STREAM_LINES_PER_SECOND
    const bytes = values.NODESTATS_LOG_STREAM_BYTES_PER_SECOND
    const perAccount = values.NODESTATS_LOG_STREAM_PER_ACCOUNT
    const maxWindowMs = values.NODESTATS_LOG_STREAM_MAX_WINDOW_SECONDS * MS_PER_SECOND
    return {
        ...DEFAULT_LOG_STREAM_POLICY,
        maxWindowMs,
        defaultWindowMs: Math.min(DEFAULT_LOG_STREAM_POLICY.defaultWindowMs, maxWindowMs),
        maxStreamsPerAccount: perAccount,
        linesPerSecond: lines,
        lineBurst: lines * 2,
        bytesPerSecond: bytes,
        byteBurst: bytes * 2,
        accountLinesPerSecond: lines * Math.min(perAccount, 4),
        accountLineBurst: lines * 2 * Math.min(perAccount, 4),
    }
}

/**
 * The limits the agent is told to stay below.
 *
 * @param policy The policy of the server.
 * @returns The limits for the `logSubscribe` message.
 */
export function agentLimits(policy: LogStreamPolicy): LogStreamLimits {
    return {
        maxLinesPerSecond: policy.linesPerSecond,
        maxBytesPerSecond: policy.bytesPerSecond,
        maxChunkRecords: LOG_STREAM_MAX_CHUNK_RECORDS,
        maxLineChars: policy.maxLineChars,
    }
}
