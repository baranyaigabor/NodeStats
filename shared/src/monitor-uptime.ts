import { z } from 'zod'
import { alertNoDataBehaviorSchema } from './alerts.js'
import { withSectionMeta } from './monitor-sections.js'

/** Kinds of probes an agent runs. */
export const UPTIME_CHECK_KINDS = ['http', 'tcp'] as const

/** States of a check. `unknown` means that no result is known yet. */
export const UPTIME_STATES = ['up', 'down', 'unknown'] as const

/** Kinds of the recorded state transitions of a check. */
export const UPTIME_EVENT_KINDS = ['down', 'recovered', 'tls_error', 'tls_ok', 'certificate_renewed'] as const

/** Kinds of alert rules that watch the checks. */
export const UPTIME_RULE_KINDS = ['tls-expiry', 'check-down'] as const

/** Prefix of the rule keys of the uptime alert rules. A key is `uptime:<rule id>:<check id>`. */
export const UPTIME_ALERT_RULE_PREFIX = 'uptime:'

/** Most checks one node may report. */
export const UPTIME_MAX_CHECKS_PER_NODE = 64

/** Days of results one check keeps. */
export const UPTIME_HISTORY_DAYS = 14

/** Most results one check keeps. */
export const UPTIME_HISTORY_MAX_ROWS = 2000

/** Days of state transitions one check keeps. */
export const UPTIME_EVENT_DAYS = 90

/** Most state transitions one check keeps. */
export const UPTIME_EVENT_MAX_ROWS = 500

/** Most rows one history or event list returns. */
export const UPTIME_LIST_MAX = 1000

/** Rows returned when the caller sends no limit. */
export const UPTIME_LIST_DEFAULT = 200

/** Longest window in days a history or event list accepts. */
export const UPTIME_MAX_RANGE_DAYS = 31

/** Window in days of a list without `from`. */
export const UPTIME_DEFAULT_RANGE_DAYS = 1

/** Most uptime alert rules one account keeps. */
export const UPTIME_MAX_RULES = 50

/** Default and limits of the days before a certificate expires at which the TLS rule fires. */
export const UPTIME_TLS_DEFAULT_DAYS = 14
export const UPTIME_TLS_MIN_DAYS = 1
export const UPTIME_TLS_MAX_DAYS = 365

/** Default and limits of the minutes a check must stay down before the down rule fires. */
export const UPTIME_DOWN_DEFAULT_MINUTES = 5
export const UPTIME_DOWN_MIN_MINUTES = 1
export const UPTIME_DOWN_MAX_MINUTES = 1440

/** Smallest age in seconds after which the result of a check counts as stale, and the default without an interval. */
export const UPTIME_STALE_MIN_SECONDS = 300

/** Number of check intervals without a new result after which a check counts as stale. */
export const UPTIME_STALE_INTERVALS = 3

/** Largest age in seconds after which the result of a check counts as stale. */
export const UPTIME_STALE_MAX_SECONDS = 86_400

export const UptimeCheckKindSchema = z.enum(UPTIME_CHECK_KINDS)
export const UptimeStateSchema = z.enum(UPTIME_STATES)
export const UptimeEventKindSchema = z.enum(UPTIME_EVENT_KINDS)
export const UptimeRuleKindSchema = z.enum(UPTIME_RULE_KINDS)
export type UptimeCheckKind = z.infer<typeof UptimeCheckKindSchema>
export type UptimeState = z.infer<typeof UptimeStateSchema>
export type UptimeEventKind = z.infer<typeof UptimeEventKindSchema>
export type UptimeRuleKind = z.infer<typeof UptimeRuleKindSchema>

const lenient = <Schema extends z.ZodType>(schema: Schema) => schema.optional().catch(undefined)
const timestamp = z.iso.datetime({ offset: true })

/** The certificate facts of a result as the agent reports them in `tls`. */
export const UptimeTlsResultSchema = z.object({
    error: lenient(z.string().max(1024)),
    notAfter: lenient(timestamp),
})

/**
 * The result of one check as the agent reports it (`uptimeChecks.checks[]` of `docs/spec/sections/network.md`). The check
 * name is the identity inside a node. `state` is the judgment of the agent after its failure threshold, `lastProbeOk` and
 * the other probe settings are not needed to judge a check and stay unread. A missing `checkedAt` falls back to the
 * collection time of the section.
 */
export const UptimeCheckResultSchema = z.object({
    name: z.string().trim().min(1).max(64),
    kind: lenient(UptimeCheckKindSchema),
    target: lenient(z.string().trim().min(1).max(2048)),
    state: UptimeStateSchema,
    checkedAt: lenient(timestamp),
    latencyMs: lenient(z.number().int().min(0).max(600_000)),
    httpStatus: lenient(z.number().int().min(100).max(599)),
    error: lenient(z.string().max(1024)),
    tls: lenient(UptimeTlsResultSchema),
    intervalSeconds: lenient(z.number().int().min(1).max(UPTIME_STALE_MAX_SECONDS)),
    consecutiveFailures: lenient(z.number().int().min(0).max(1_000_000)),
})
export type UptimeCheckResult = z.infer<typeof UptimeCheckResultSchema>

/**
 * The `uptimeChecks` section: the latest result of every check the administrator configured on the agent. The entries
 * are validated one by one with {@link UptimeCheckResultSchema}, so one malformed result never hides the others.
 */
export const UptimeChecksSectionSchema = withSectionMeta(
    z.object({ checks: z.array(z.unknown()).max(UPTIME_MAX_CHECKS_PER_NODE).optional() }),
)
export type UptimeChecksSection = z.infer<typeof UptimeChecksSectionSchema>

/** Latest state of one check. */
export const UptimeCheckSchema = z.object({
    id: z.uuid(),
    nodeId: z.uuid(),
    nodeName: z.string().optional(),
    name: z.string(),
    kind: UptimeCheckKindSchema.nullable(),
    target: z.string().nullable(),
    state: UptimeStateSchema,
    stateSince: timestamp.nullable(),
    checkedAt: timestamp,
    latencyMs: z.number().int().nullable(),
    httpStatus: z.number().int().nullable(),
    tlsError: z.string().nullable(),
    certNotAfter: timestamp.nullable(),
    certDaysLeft: z.number().int().nullable(),
    consecutiveFailures: z.number().int().nonnegative(),
    stale: z.boolean(),
})
export type UptimeCheck = z.infer<typeof UptimeCheckSchema>

/** The checks of one node. */
export const NodeUptimeSchema = z.object({ checks: z.array(UptimeCheckSchema) })
export type NodeUptime = z.infer<typeof NodeUptimeSchema>

/** Counters of the checks of an account. */
export const UptimeSummarySchema = z.object({
    up: z.number().int().nonnegative(),
    down: z.number().int().nonnegative(),
    stale: z.number().int().nonnegative(),
    certificateProblems: z.number().int().nonnegative(),
})
export type UptimeSummary = z.infer<typeof UptimeSummarySchema>

/** The checks of every node of the account with their summary. */
export const AccountUptimeSchema = z.object({ summary: UptimeSummarySchema, checks: z.array(UptimeCheckSchema) })
export type AccountUptime = z.infer<typeof AccountUptimeSchema>

/** One stored result of a check. */
export const UptimeResultSchema = z.object({
    at: timestamp,
    state: UptimeStateSchema,
    latencyMs: z.number().int().nullable(),
    httpStatus: z.number().int().nullable(),
    tlsError: z.string().nullable(),
})
export type UptimeResult = z.infer<typeof UptimeResultSchema>

/** One recorded state transition of a check. */
export const UptimeEventSchema = z.object({
    id: z.string(),
    checkId: z.uuid(),
    checkName: z.string(),
    kind: UptimeEventKindSchema,
    at: timestamp,
    detail: z.string().nullable(),
})
export type UptimeEvent = z.infer<typeof UptimeEventSchema>

/** Query of a result or event list. The window is the last day without `from`. */
export const UptimeListQuerySchema = z.object({
    from: timestamp.optional(),
    to: timestamp.optional(),
    limit: z.coerce.number().int().min(1).max(UPTIME_LIST_MAX).default(UPTIME_LIST_DEFAULT),
})
export type UptimeListQuery = z.infer<typeof UptimeListQuerySchema>

/** Results of one check, newest first. */
export const UptimeHistorySchema = z.object({
    check: UptimeCheckSchema,
    from: timestamp,
    to: timestamp,
    results: z.array(UptimeResultSchema),
    truncated: z.boolean(),
})
export type UptimeHistory = z.infer<typeof UptimeHistorySchema>

/** State transitions of the checks of one node, newest first. */
export const UptimeEventListSchema = z.object({
    from: timestamp,
    to: timestamp,
    events: z.array(UptimeEventSchema),
    truncated: z.boolean(),
})
export type UptimeEventList = z.infer<typeof UptimeEventListSchema>

const ruleScope = {
    nodeId: z.uuid().nullable().default(null),
    checkName: z.string().trim().min(1).max(64).nullable().default(null),
    noData: alertNoDataBehaviorSchema.default('keep'),
    enabled: z.boolean().default(true),
}

/**
 * Input of an uptime alert rule. A rule without a node covers every node and a rule without a check name covers every
 * check. Each covered check is its own incident.
 */
export const UptimeRuleInputSchema = z.discriminatedUnion('kind', [
    z.object({
        kind: z.literal('tls-expiry'),
        daysBefore: z.number().int().min(UPTIME_TLS_MIN_DAYS).max(UPTIME_TLS_MAX_DAYS).default(UPTIME_TLS_DEFAULT_DAYS),
        ...ruleScope,
    }),
    z.object({
        kind: z.literal('check-down'),
        downMinutes: z
            .number()
            .int()
            .min(UPTIME_DOWN_MIN_MINUTES)
            .max(UPTIME_DOWN_MAX_MINUTES)
            .default(UPTIME_DOWN_DEFAULT_MINUTES),
        ...ruleScope,
    }),
])
export type UptimeRuleInput = z.infer<typeof UptimeRuleInputSchema>

/** One stored uptime alert rule. */
export const UptimeRuleSchema = z.object({
    id: z.uuid(),
    kind: UptimeRuleKindSchema,
    daysBefore: z.number().int().nullable(),
    downMinutes: z.number().int().nullable(),
    nodeId: z.uuid().nullable(),
    checkName: z.string().nullable(),
    noData: alertNoDataBehaviorSchema,
    enabled: z.boolean(),
    createdAt: timestamp,
    updatedAt: timestamp,
})
export type UptimeRule = z.infer<typeof UptimeRuleSchema>

export const UptimeRuleListSchema = z.object({ rules: z.array(UptimeRuleSchema) })
export type UptimeRuleList = z.infer<typeof UptimeRuleListSchema>
