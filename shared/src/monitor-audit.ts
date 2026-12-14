import { z } from 'zod'
import { alertNoDataBehaviorSchema } from './alerts.js'
import { SectionStatusSchema, withSectionMeta } from './monitor-sections.js'
import { AUTH_COVERAGES, AUTH_EVENT_KINDS, AUTH_EVENT_SERVICES, AUTH_EVENTS_REASONS } from './sections/network.js'

/**
 * Where the authentication events of a node come from: the systemd journal or the auth log of Linux, the Windows
 * event log or the macOS unified log. `none` means that no source could be read.
 */
export const AUDIT_COVERAGES = AUTH_COVERAGES

/**
 * Event kinds the agent aggregates. The server stores every other well-formed kind as it is, so a kind of a newer agent
 * is kept and listed, but only these are named in the documentation and the filters of the server.
 */
export const AUDIT_EVENT_KINDS = AUTH_EVENT_KINDS

/** Services the agent names on an event: the process on Linux and macOS, the logon type on Windows. */
export const AUDIT_EVENT_SERVICES = AUTH_EVENT_SERVICES

/**
 * Reasons the agent gives for an `eventsStatus` that is not the plain result of reading the source. `stateNotWritable`
 * means that the agent could not save its reading position and counts, so its status is `unknown` or `stale` instead of
 * `ok`. The server stores every other well-formed reason as it is, so a reason of a newer agent is kept.
 */
export const AUDIT_EVENTS_REASONS = AUTH_EVENTS_REASONS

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

/** Most failed authentication burst rules one account keeps. */
export const AUDIT_MAX_RULES = 50

/** Event kinds a failed authentication burst rule can count. */
export const AUDIT_BURST_KINDS = ['loginFailure', 'invalidUser'] as const

/** Default kinds a failed authentication burst rule counts. */
export const AUDIT_BURST_DEFAULT_KINDS: readonly AuditBurstKind[] = ['loginFailure']

/** Default and limits of the number of failed attempts at which a burst rule fires. */
export const AUDIT_BURST_DEFAULT_THRESHOLD = 20
export const AUDIT_BURST_MIN_THRESHOLD = 1
export const AUDIT_BURST_MAX_THRESHOLD = 100_000

/** Default and limits of the sliding window in minutes in which a burst rule counts attempts. */
export const AUDIT_BURST_DEFAULT_WINDOW_MINUTES = 10
export const AUDIT_BURST_MIN_WINDOW_MINUTES = 5
export const AUDIT_BURST_MAX_WINDOW_MINUTES = 1440

export const AuditCoverageSchema = z.enum(AUDIT_COVERAGES)
export const AuditEventServiceSchema = z.enum(AUDIT_EVENT_SERVICES)
export const AuditGranularitySchema = z.enum(AUDIT_GRANULARITIES)
export type AuditCoverage = z.infer<typeof AuditCoverageSchema>
export type AuditEventService = z.infer<typeof AuditEventServiceSchema>
export type AuditGranularity = z.infer<typeof AuditGranularitySchema>
export const AuditBurstKindSchema = z.enum(AUDIT_BURST_KINDS)
export type AuditBurstKind = z.infer<typeof AuditBurstKindSchema>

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
        eventsReason: lenient(token),
        sourceStatus: lenient(
            z.object({
                journal: lenient(SectionStatusSchema),
                authlog: lenient(SectionStatusSchema),
                eventlog: lenient(SectionStatusSchema),
                unifiedlog: lenient(SectionStatusSchema),
            }),
        ),
        lastOkAt: lenient(timestamp),
        bucketSeconds: lenient(z.number().int().min(AUDIT_BUCKET_SECONDS_MIN).max(AUDIT_BUCKET_SECONDS_MAX)),
        eventsDropped: lenient(count),
        events: z.array(z.unknown()).max(AUDIT_MAX_BUCKETS_PER_DELIVERY).optional(),
        sessions: lenient(AuthSessionsSchema),
    }),
)
export type AuthEventsSection = z.infer<typeof AuthEventsSectionSchema>

/**
 * What the server knows about the audit sources of one node. `eventsReason` explains an `eventsStatus` that is not the
 * plain result of reading the source (`stateNotWritable`). The counters of such a report are stored like any other, but
 * the agent does not vouch for them and no rule evaluates a node whose status is not `ok`.
 */
export const AuditStateSchema = z.object({
    coverage: AuditCoverageSchema.nullable(),
    eventsStatus: SectionStatusSchema,
    eventsReason: z.string().nullable(),
    journalStatus: SectionStatusSchema.nullable(),
    authlogStatus: SectionStatusSchema.nullable(),
    eventlogStatus: SectionStatusSchema.nullable(),
    unifiedlogStatus: SectionStatusSchema.nullable(),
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
    service: token.optional(),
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

/**
 * Input of a failed authentication burst rule. The rule fires for a node when the counted events of the node reach the
 * threshold inside the sliding window. A rule without a node covers every node that reports authentication events and
 * each covered node is its own incident. A rule without services counts the events of every service, otherwise only
 * those of the listed ones, for example the logon types `rdp` and `network` of a Windows host. The counters come in
 * buckets of the agent, so a bucket counts when any part of it lies inside the window.
 */
export const AuditRuleInputSchema = z.object({
    threshold: z
        .number()
        .int()
        .min(AUDIT_BURST_MIN_THRESHOLD)
        .max(AUDIT_BURST_MAX_THRESHOLD)
        .default(AUDIT_BURST_DEFAULT_THRESHOLD),
    windowMinutes: z
        .number()
        .int()
        .min(AUDIT_BURST_MIN_WINDOW_MINUTES)
        .max(AUDIT_BURST_MAX_WINDOW_MINUTES)
        .default(AUDIT_BURST_DEFAULT_WINDOW_MINUTES),
    kinds: z
        .array(AuditBurstKindSchema)
        .min(1)
        .max(AUDIT_BURST_KINDS.length)
        .refine((kinds) => new Set(kinds).size === kinds.length, 'Kinds must be unique.')
        .default([...AUDIT_BURST_DEFAULT_KINDS]),
    services: z
        .array(AuditEventServiceSchema)
        .max(AUDIT_EVENT_SERVICES.length)
        .refine((services) => new Set(services).size === services.length, 'Services must be unique.')
        .default([]),
    nodeId: z.uuid().nullable().default(null),
    noData: alertNoDataBehaviorSchema.default('keep'),
    enabled: z.boolean().default(true),
})
export type AuditRuleInput = z.infer<typeof AuditRuleInputSchema>

/** One stored failed authentication burst rule. */
export const AuditRuleSchema = z.object({
    id: z.uuid(),
    threshold: z.number().int(),
    windowMinutes: z.number().int(),
    kinds: z.array(AuditBurstKindSchema),
    services: z.array(AuditEventServiceSchema),
    nodeId: z.uuid().nullable(),
    noData: alertNoDataBehaviorSchema,
    enabled: z.boolean(),
    createdAt: timestamp,
    updatedAt: timestamp,
})
export type AuditRule = z.infer<typeof AuditRuleSchema>

export const AuditRuleListSchema = z.object({ rules: z.array(AuditRuleSchema) })
export type AuditRuleList = z.infer<typeof AuditRuleListSchema>
