import { z } from 'zod'
import { WorkloadTargetSchema } from './monitor-workload-actions.js'

/** Feature name an agent lists in `hello.features` when it implements the log stream messages of protocol version 1. */
export const LOG_STREAM_FEATURE = 'logStream.v1'

/** Largest number of feature names an agent may list in `hello.features`. */
export const CONTROL_MAX_FEATURES = 16

/** Largest number of records in one `logChunk`. */
export const LOG_STREAM_MAX_CHUNK_RECORDS = 200

/** Longest source name of a record in characters. */
export const LOG_STREAM_MAX_SOURCE_CHARS = 64

/** Longest line the schema accepts from an agent. The server truncates to its own, shorter line limit. */
export const LOG_STREAM_MAX_INPUT_LINE_CHARS = 16_384

/** Largest number of history lines a subscription may ask the agent for. */
export const LOG_STREAM_MAX_TAIL = 200

/** History lines requested when the browser does not say. */
export const LOG_STREAM_DEFAULT_TAIL = 50

/** Window in seconds a stream stays open when the browser does not say. */
export const LOG_STREAM_DEFAULT_WINDOW_SECONDS = 300

/** Longest window in seconds a browser may ask for. A server policy may allow less. */
export const LOG_STREAM_MAX_WINDOW_SECONDS = 900

const timestamp = z.iso.datetime({ offset: true })
const streamId = z.uuid()

/** Why an agent ends a stream by itself. */
export const AgentLogEndReasonSchema = z.enum(['finished', 'sourceGone', 'denied', 'unsupported', 'error'])
export type AgentLogEndReason = z.infer<typeof AgentLogEndReasonSchema>

/** Why the server ends a stream. Everything but `nodeOffline` is also sent to the agent. */
export const ServerLogEndReasonSchema = z.enum([
    'windowEnded',
    'permissionRevoked',
    'cancelled',
    'credentialRevoked',
    'serverShutdown',
    'idle',
    'nodeOffline',
])
export type ServerLogEndReason = z.infer<typeof ServerLogEndReasonSchema>

/** The reasons a stream can end for the browser. `slowConsumer` only ends one subscriber, not the stream. */
export const LogStreamEndReasonSchema = z.enum([
    ...AgentLogEndReasonSchema.options,
    ...ServerLogEndReasonSchema.options,
    'slowConsumer',
])
export type LogStreamEndReason = z.infer<typeof LogStreamEndReasonSchema>

/** Reasons a skipped marker names. */
export const LogDropReasonSchema = z.enum([
    'rateLimit',
    'byteLimit',
    'accountLimit',
    'overflow',
    'late',
    'agent',
    'resumeGap',
])
export type LogDropReason = z.infer<typeof LogDropReasonSchema>

/** One line an agent reads from a source. `seq` is the agent's own counter per source and breaks timestamp ties. */
export const LogRecordInputSchema = z.object({
    source: z.string().min(1).max(LOG_STREAM_MAX_SOURCE_CHARS),
    timestamp,
    text: z.string().max(LOG_STREAM_MAX_INPUT_LINE_CHARS),
    seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    stream: z.enum(['stdout', 'stderr']).optional(),
})
export type LogRecordInput = z.infer<typeof LogRecordInputSchema>

/** Lines the agent had to skip itself before they reached the server. */
export const AgentDropReportSchema = z.object({
    count: z.number().int().min(1).max(1_000_000_000),
    source: z.string().min(1).max(LOG_STREAM_MAX_SOURCE_CHARS).optional(),
})

/** Limits the server tells the agent in `logSubscribe`. The agent stays below them and reports what it skipped. */
export const LogStreamLimitsSchema = z.object({
    maxLinesPerSecond: z.number().int().positive(),
    maxBytesPerSecond: z.number().int().positive(),
    maxChunkRecords: z.number().int().positive(),
    maxLineChars: z.number().int().positive(),
})
export type LogStreamLimits = z.infer<typeof LogStreamLimitsSchema>

/** Fields of the server message that opens a stream on the agent. The control protocol adds the envelope. */
export const logSubscribeFields = {
    streamId,
    target: WorkloadTargetSchema,
    tail: z.number().int().min(0).max(LOG_STREAM_MAX_TAIL),
    expiresAt: timestamp,
    limits: LogStreamLimitsSchema,
}

/** Fields of the agent message that carries log lines. The control protocol adds the envelope. */
export const logChunkFields = {
    streamId,
    records: z.array(LogRecordInputSchema).max(LOG_STREAM_MAX_CHUNK_RECORDS),
    dropped: AgentDropReportSchema.optional(),
}

/** Fields of the agent message that ends a stream. The control protocol adds the envelope. */
export const agentLogEndFields = {
    streamId,
    reason: AgentLogEndReasonSchema,
    message: z.string().max(512).optional(),
}

/** Fields of the server message that ends a stream on the agent. The control protocol adds the envelope. */
export const serverLogEndFields = {
    streamId,
    reason: ServerLogEndReasonSchema.exclude(['nodeOffline']),
    message: z.string().max(512).optional(),
}

/** Query of the browser endpoint. Without `streamId` a new stream opens for `target`, with it a held stream resumes. */
export const LogStreamQuerySchema = z
    .object({
        target: WorkloadTargetSchema.optional(),
        streamId: streamId.optional(),
        windowSeconds: z.coerce.number().int().min(1).max(LOG_STREAM_MAX_WINDOW_SECONDS).optional(),
        tail: z.coerce.number().int().min(0).max(LOG_STREAM_MAX_TAIL).optional(),
    })
    .refine((query) => query.target !== undefined || query.streamId !== undefined, {
        message: 'target or streamId is required',
    })
export type LogStreamQuery = z.infer<typeof LogStreamQuerySchema>

/** First event of every browser connection: the stream and the guidance to reconnect. */
export const LogStreamOpenSchema = z.object({
    streamId,
    nodeId: z.uuid(),
    target: WorkloadTargetSchema,
    startedAt: timestamp,
    windowEndsAt: timestamp,
    sequence: z.number().int().min(0),
    resumed: z.boolean(),
    retryMs: z.number().int().positive(),
    limits: LogStreamLimitsSchema,
})
export type LogStreamOpen = z.infer<typeof LogStreamOpenSchema>

/** A line of the merged stream. `sequence` is per stream and gap free, markers included. */
export const LogStreamRecordSchema = z.object({
    sequence: z.number().int().min(1),
    source: z.string(),
    timestamp,
    text: z.string(),
    stream: z.enum(['stdout', 'stderr']).optional(),
    truncated: z.boolean().optional(),
})
export type LogStreamRecord = z.infer<typeof LogStreamRecordSchema>

/** Marker for lines that did not reach the browser. It takes a sequence number like a line. */
export const LogStreamDroppedSchema = z.object({
    sequence: z.number().int().min(1),
    count: z.number().int().min(1),
    reason: LogDropReasonSchema,
    source: z.string().optional(),
})
export type LogStreamDropped = z.infer<typeof LogStreamDroppedSchema>

/** Last event of a stream. `reconnect` is `false` when opening the same stream again is pointless. */
export const LogStreamEndSchema = z.object({
    sequence: z.number().int().min(0),
    reason: LogStreamEndReasonSchema,
    reconnect: z.boolean(),
    message: z.string().optional(),
})
export type LogStreamEnd = z.infer<typeof LogStreamEndSchema>

/** Names of the server-sent events of the browser endpoint. `keepalive` carries no data worth reading. */
export const LOG_STREAM_EVENT_NAMES = ['open', 'log', 'dropped', 'end', 'keepalive'] as const

/** One event of the browser stream, before it is framed as server-sent event. */
export type LogStreamEvent =
    | { type: 'open'; id: number; data: LogStreamOpen }
    | { type: 'log'; id: number; data: LogStreamRecord }
    | { type: 'dropped'; id: number; data: LogStreamDropped }
    | { type: 'end'; id: number; data: LogStreamEnd }
    | { type: 'keepalive'; id: number; data: Record<string, never> }
