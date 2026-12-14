import { z } from 'zod'
import { SectionStatusSchema, withSectionMeta } from './monitor-sections.js'

/** Where the authentication events of a node come from. `none` means that no source could be read. */
export const AUDIT_COVERAGES = ['journal', 'authlog', 'none'] as const

/** Time resolutions of an audit event list. */
export const AUDIT_GRANULARITIES = ['bucket', 'hour', 'day'] as const

/** Shortest and longest bucket width in seconds the server accepts from an agent. */
export const AUDIT_BUCKET_SECONDS_MIN = 60
export const AUDIT_BUCKET_SECONDS_MAX = 3600

/** Most buckets one delivery may carry. */
export const AUDIT_MAX_BUCKETS_PER_DELIVERY = 512

/** Days the buckets of a node are kept. */
export const AUDIT_RETENTION_DAYS = 30

/** Most rows one audit list returns. */
export const AUDIT_LIST_MAX = 2000

/** Longest window in days an audit list accepts. */
export const AUDIT_MAX_RANGE_DAYS = 31

/** Window in days of an audit list without `from`. */
export const AUDIT_DEFAULT_RANGE_DAYS = 7

/** Age in seconds after which the latest audit report of a node counts as stale. */
export const AUDIT_STALE_AFTER_SECONDS = 1800

export const AuditCoverageSchema = z.enum(AUDIT_COVERAGES)
export const AuditGranularitySchema = z.enum(AUDIT_GRANULARITIES)
export type AuditCoverage = z.infer<typeof AuditCoverageSchema>
export type AuditGranularity = z.infer<typeof AuditGranularitySchema>

const lenient = <Schema extends z.ZodType>(schema: Schema) => schema.optional().catch(undefined)
const token = z.string().regex(/^[A-Za-z][A-Za-z0-9]{0,31}$/)
const count = z.number().int().nonnegative().max(1_000_000_000)
const timestamp = z.iso.datetime({ offset: true })

/**
 * One aggregated counter of the `authEvents` section. The fields the agent adds for an administrator who opted in to
 * source details (users and addresses) are not declared, so they are dropped on parse and never stored.
 */
export const AuthEventEntrySchema = z.object({
    kind: token,
    service: lenient(token),
    bucketStart: timestamp,
    count,
})
export type AuthEventEntry = z.infer<typeof AuthEventEntrySchema>

/** Sessions of the `authEvents` section. The list items stay on the agent side of this contract except their number. */
export const AuthSessionsSchema = z.object({
    status: lenient(SectionStatusSchema),
    source: lenient(token),
    total: lenient(count),
    items: lenient(z.array(z.object({ remote: lenient(z.boolean()) })).max(1024)),
})

/**
 * The `authEvents` section: aggregated counters per time bucket with source and coverage metadata. The entries are
 * validated one by one with {@link AuthEventEntrySchema}, so one malformed counter never hides the others.
 */
export const AuthEventsSectionSchema = withSectionMeta(
    z.object({
        version: lenient(z.number().int().min(1).max(1000)),
        coverage: lenient(AuditCoverageSchema),
        eventsStatus: lenient(SectionStatusSchema),
        sourceStatus: lenient(
            z.object({ journal: lenient(SectionStatusSchema), authlog: lenient(SectionStatusSchema) }),
        ),
        lastOkAt: lenient(timestamp),
        bucketSeconds: lenient(z.number().int().min(AUDIT_BUCKET_SECONDS_MIN).max(AUDIT_BUCKET_SECONDS_MAX)),
        eventsDropped: lenient(count),
        events: z.array(z.unknown()).max(AUDIT_MAX_BUCKETS_PER_DELIVERY).optional(),
        sessions: lenient(AuthSessionsSchema),
    }),
)
export type AuthEventsSectionInput = z.infer<typeof AuthEventsSectionSchema>

/** What the server knows about the audit sources of one node. */
export const AuditStateSchema = z.object({
    coverage: AuditCoverageSchema.nullable(),
    eventsStatus: SectionStatusSchema,
    journalStatus: SectionStatusSchema.nullable(),
    authlogStatus: SectionStatusSchema.nullable(),
    lastOkAt: timestamp.nullable(),
    bucketSeconds: z.number().int().nullable(),
    eventsDropped: z.number().int().nonnegative(),
    sessions: z.object({
        status: SectionStatusSchema.nullable(),
        source: z.string().nullable(),
        total: z.number().int().nonnegative().nullable(),
        remote: z.number().int().nonnegative().nullable(),
    }),
    updatedAt: timestamp,
    stale: z.boolean(),
})
export type AuditState = z.infer<typeof AuditStateSchema>

/** One counter of an audit list. */
export const AuditBucketSchema = z.object({
    bucketStart: timestamp,
    kind: z.string(),
    service: z.string().nullable(),
    count: z.number().int().nonnegative(),
})
export type AuditBucket = z.infer<typeof AuditBucketSchema>

/** Query of the audit list and the summary. The window is the last 7 days without `from`. */
export const AuditQuerySchema = z.object({
    from: timestamp.optional(),
    to: timestamp.optional(),
    kind: token.optional(),
    granularity: AuditGranularitySchema.default('hour'),
})
export type AuditQuery = z.infer<typeof AuditQuerySchema>

/** Audit counters of one node. A node that never reported the section has no state. */
export const NodeAuditEventsSchema = z.object({
    from: timestamp,
    to: timestamp,
    granularity: AuditGranularitySchema,
    state: AuditStateSchema.nullable(),
    buckets: z.array(AuditBucketSchema),
    truncated: z.boolean(),
})
export type NodeAuditEvents = z.infer<typeof NodeAuditEventsSchema>

/** Totals of one kind and service inside a window. */
export const AuditTotalSchema = z.object({
    kind: z.string(),
    service: z.string().nullable(),
    count: z.number().int().nonnegative(),
})
export type AuditTotal = z.infer<typeof AuditTotalSchema>

/** Audit summary of one node. */
export const NodeAuditSummarySchema = z.object({
    from: timestamp,
    to: timestamp,
    state: AuditStateSchema.nullable(),
    totals: z.array(AuditTotalSchema),
    total: z.number().int().nonnegative(),
    firstBucketAt: timestamp.nullable(),
    lastBucketAt: timestamp.nullable(),
})
export type NodeAuditSummary = z.infer<typeof NodeAuditSummarySchema>
