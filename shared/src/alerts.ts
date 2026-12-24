import { z } from 'zod'
import { HEALTH_ALERTABLE_CHECK_IDS, type HealthAlertableCheckId } from './monitor-health.js'

/** Lifecycle states of one incident for a rule on a node. `resolved` stays until the next breach opens a new episode. */
export const ALERT_STATES = ['ok', 'pending', 'firing', 'resolved'] as const
export const alertStateSchema = z.enum(ALERT_STATES)
export type AlertState = z.infer<typeof alertStateSchema>

/** What a rule does when its data is unknown: freeze the state, treat it as healthy, or treat it as a breach. */
export const ALERT_NO_DATA_BEHAVIORS = ['keep', 'resolve', 'fire'] as const
export const alertNoDataBehaviorSchema = z.enum(ALERT_NO_DATA_BEHAVIORS)
export type AlertNoDataBehavior = z.infer<typeof alertNoDataBehaviorSchema>

/** Host rules the shared server evaluator owns when server evaluation is enabled for an account. */
export const SERVER_HOST_ALERT_RULES = ['offline', 'cpu', 'gpu', 'memory', 'disk', 'upload', 'download'] as const
export const serverHostAlertRuleSchema = z.enum(SERVER_HOST_ALERT_RULES)
export type ServerHostAlertRule = z.infer<typeof serverHostAlertRuleSchema>

/** Prefix of rule keys that belong to an account Prometheus alert. */
export const PROMETHEUS_ALERT_RULE_PREFIX = 'prometheus:'
const prometheusRuleKey = /^prometheus:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

/** Rule family used for restart incidents, which are evaluated only by the local evaluator. */
export const RESTART_ALERT_RULE_FAMILY = 'restarts'

/** Prefix of rule keys of memory growth incidents, evaluated only by the server from its own memory history. */
export const MEMORY_GROWTH_ALERT_RULE_PREFIX = 'memory_growth:'

/** Rule family a rule-scoped mute uses to cover every memory growth incident. */
export const MEMORY_GROWTH_ALERT_RULE_FAMILY = 'memory_growth'

/** Prefix of rule keys of the uptime rule templates. A key is `uptime:<rule id>:<check id>`. */
export const UPTIME_ALERT_RULE_PREFIX = 'uptime:'

/** Prefix of rule keys of the failed authentication rule templates. A key is `auth:<rule id>:<node id>`. */
export const AUDIT_ALERT_RULE_PREFIX = 'auth:'

/** Prefix of rule keys of the process alert rule templates. A key is `process:<rule id>:<node id>`. */
export const PROCESS_ALERT_RULE_PREFIX = 'process:'

/** Rule family a rule-scoped mute uses to cover every process alert incident. */
export const PROCESS_ALERT_RULE_FAMILY = 'process'

/** Prefix of rule keys of the hardware health rules. A key is `hardware_health:<check id>` and the incident belongs to a node. */
export const HARDWARE_HEALTH_ALERT_RULE_PREFIX = 'hardware_health:'

/** Rule family a rule-scoped mute uses to cover every hardware health incident. */
export const HARDWARE_HEALTH_ALERT_RULE_FAMILY = 'hardware_health'

/**
 * The alert preference that switches the rule of each alertable health check. All three are on by default (decision D5).
 * The device evaluator reads the same names from `shared/src/workspace-panel.cts`.
 */
export const HARDWARE_HEALTH_ALERT_PREFERENCES = {
    smart: 'smartFailure',
    memoryEcc: 'memoryEcc',
    stabilityFailure: 'stabilityFailure',
} as const satisfies Record<HealthAlertableCheckId, string>

/** Default no-data behavior of the health rules: a section that is old or a check that could not run changes nothing. */
export const DEFAULT_HARDWARE_HEALTH_ALERT_NO_DATA: AlertNoDataBehavior = 'keep'

/**
 * Builds the rule key of a health check.
 * @param checkId Alertable check of the `hardwareHealth` section.
 */
export function hardwareHealthRuleKey(checkId: HealthAlertableCheckId): string {
    return HARDWARE_HEALTH_ALERT_RULE_PREFIX + checkId
}

/**
 * Reads the check out of a health rule key.
 * @param rule Rule key of an incident.
 * @returns The alertable check, or null when the key is not a health rule key.
 */
export function hardwareHealthRuleCheck(rule: string): HealthAlertableCheckId | null {
    if (!rule.startsWith(HARDWARE_HEALTH_ALERT_RULE_PREFIX)) return null
    const checkId = rule.slice(HARDWARE_HEALTH_ALERT_RULE_PREFIX.length)
    return HEALTH_ALERTABLE_CHECK_IDS.find((id) => id === checkId) ?? null
}

const UUID_PATTERN = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}'
const TEMPLATE_RULE_PREFIXES = `(?:${UPTIME_ALERT_RULE_PREFIX}|${AUDIT_ALERT_RULE_PREFIX}|${PROCESS_ALERT_RULE_PREFIX})`
const templateRuleKey = new RegExp(`^(${TEMPLATE_RULE_PREFIXES}${UUID_PATTERN}):${UUID_PATTERN}$`)
const templateRuleFamilyKey = new RegExp(`^${TEMPLATE_RULE_PREFIXES}${UUID_PATTERN}$`)

export const alertRuleKeySchema = z.union([serverHostAlertRuleSchema, z.string().regex(prometheusRuleKey)])
export const alertMuteRuleSchema = z.union([
    alertRuleKeySchema,
    z.literal(RESTART_ALERT_RULE_FAMILY),
    z.literal(MEMORY_GROWTH_ALERT_RULE_FAMILY),
    z.literal(HARDWARE_HEALTH_ALERT_RULE_FAMILY),
    z.literal(PROCESS_ALERT_RULE_FAMILY),
    z.string().regex(templateRuleFamilyKey),
])
export type AlertRuleKey = z.infer<typeof alertRuleKeySchema>

/** Default no-data behavior per server host rule. Offline resolves because a node that never reported is not offline. */
export const DEFAULT_ALERT_NO_DATA: Readonly<Record<ServerHostAlertRule, AlertNoDataBehavior>> = {
    offline: 'resolve',
    cpu: 'keep',
    gpu: 'keep',
    memory: 'keep',
    disk: 'keep',
    upload: 'keep',
    download: 'keep',
}

/** Default no-data behavior of Prometheus rules: a scrape gap must not close or open an incident. */
export const DEFAULT_PROMETHEUS_ALERT_NO_DATA: AlertNoDataBehavior = 'keep'

/** Quick snooze length used by the tray, the command palette and the alert UI. */
export const ALERT_QUICK_SNOOZE_MINUTES = 60
/** Longest accepted snooze so that a mute can never silence an account forever. */
export const ALERT_MAX_SNOOZE_MINUTES = 30 * 24 * 60
export const ALERT_MUTE_LIMIT = 64

/**
 * Reads the rule family of a rule template incident. One template rule watches many targets (checks or nodes), and a
 * snooze of the rule silences all of them.
 * @param rule Rule key such as `uptime:<rule id>:<check id>`.
 * @returns The key of the rule, such as `uptime:<rule id>`, or null when the key is not a template rule key.
 */
export function ruleTemplateFamily(rule: string): string | null {
    return templateRuleKey.exec(rule)?.[1] ?? null
}

/**
 * Maps any rule key to the family a rule-scoped mute targets.
 * @param rule Rule key such as `cpu`, `prometheus:<id>`, `restart:workload.docker.abc`, `hardware_health:smart` or `uptime:<rule id>:<check id>`.
 */
export function alertRuleFamily(rule: string): string {
    if (rule.startsWith('restart:')) return RESTART_ALERT_RULE_FAMILY
    if (rule.startsWith(HARDWARE_HEALTH_ALERT_RULE_PREFIX)) return HARDWARE_HEALTH_ALERT_RULE_FAMILY
    const template = ruleTemplateFamily(rule)
    if (template !== null) return template
    return isServerOnlyRule(rule) ? MEMORY_GROWTH_ALERT_RULE_FAMILY : rule
}

/**
 * Tells whether a rule exists only on the server because it needs history the devices do not keep.
 * @param rule Rule key of an incident.
 */
export function isServerOnlyRule(rule: string): boolean {
    return rule.startsWith(MEMORY_GROWTH_ALERT_RULE_PREFIX)
}

/**
 * Tells whether the shared server evaluator evaluates a rule.
 * @param rule Rule key of an incident.
 */
export function isServerEvaluatedRule(rule: string): boolean {
    return (
        (SERVER_HOST_ALERT_RULES as readonly string[]).includes(rule) ||
        prometheusRuleKey.test(rule) ||
        hardwareHealthRuleCheck(rule) !== null
    )
}

export type AlertDeliverySource = 'server' | 'local'

/**
 * Decides which side delivers an incident to external channels so that exactly one source ever does.
 * An account-less client always delivers locally. A connected account delivers server-only rules from the server
 * always, other server-evaluated rules from the server only when server evaluation is enabled, and every other rule
 * from the local evaluator.
 * @param input Account identity, the server evaluation flag and the rule key of the incident.
 */
export function alertDeliverySource(input: {
    account: string | null | undefined
    serverEvaluation: boolean
    rule: string
}): AlertDeliverySource {
    if (!input.account) return 'local'
    if (isServerOnlyRule(input.rule)) return 'server'
    if (!input.serverEvaluation) return 'local'
    return isServerEvaluatedRule(input.rule) ? 'server' : 'local'
}

const timestamp = z.iso.datetime({ offset: true })

export const alertMuteScopeSchema = z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('account') }),
    z.strictObject({ kind: z.literal('node'), nodeId: z.uuid() }),
    z.strictObject({ kind: z.literal('rule'), rule: alertMuteRuleSchema }),
])
export type AlertMuteScope = z.infer<typeof alertMuteScopeSchema>

export const alertMuteSchema = z.object({
    id: z.uuid(),
    scope: alertMuteScopeSchema,
    mutedUntil: timestamp,
    createdAt: timestamp,
})
export type AlertMute = z.infer<typeof alertMuteSchema>

export const alertMuteInputSchema = z.object({ scope: alertMuteScopeSchema, mutedUntil: timestamp })
export type AlertMuteInput = z.infer<typeof alertMuteInputSchema>

export const alertQuickMuteInputSchema = z.object({
    scope: alertMuteScopeSchema.optional(),
    minutes: z.number().int().min(1).max(ALERT_MAX_SNOOZE_MINUTES).optional(),
})
export type AlertQuickMuteInput = z.infer<typeof alertQuickMuteInputSchema>

export const alertMuteListSchema = z.object({ mutes: z.array(alertMuteSchema), now: timestamp })
export type AlertMuteList = z.infer<typeof alertMuteListSchema>

/**
 * Builds a stable key that identifies the target of a mute so that one scope owns one row.
 * @param scope Mute scope.
 */
export function alertMuteScopeKey(scope: AlertMuteScope): string {
    switch (scope.kind) {
        case 'account':
            return 'account'
        case 'node':
            return 'node:' + scope.nodeId.toLowerCase()
        case 'rule':
            return 'rule:' + scope.rule
        default: {
            const unreachable: never = scope
            return unreachable
        }
    }
}

/**
 * Tells whether a mute applies to an incident target at a point in time.
 * @param mute Mute scope and expiry.
 * @param target Node id and rule key of the incident.
 * @param at Epoch milliseconds to evaluate.
 */
export function alertMuteApplies(
    mute: { scope: AlertMuteScope; mutedUntil: number },
    target: { nodeId: string | null; rule: string },
    at: number,
): boolean {
    if (mute.mutedUntil <= at) return false
    switch (mute.scope.kind) {
        case 'account':
            return true
        case 'node':
            return target.nodeId !== null && mute.scope.nodeId.toLowerCase() === target.nodeId.toLowerCase()
        case 'rule':
            return (
                mute.scope.rule === alertRuleFamily(target.rule) ||
                (mute.scope.rule === PROCESS_ALERT_RULE_FAMILY && target.rule.startsWith(PROCESS_ALERT_RULE_PREFIX))
            )
        default: {
            const unreachable: never = mute.scope
            return unreachable
        }
    }
}

export const alertSettingsSchema = z.object({
    serverEvaluation: z.boolean(),
    timeZone: z.string().min(1).max(64),
    preferences: z.record(z.string(), z.union([z.boolean(), z.number(), z.string()])),
    noData: z.record(serverHostAlertRuleSchema, alertNoDataBehaviorSchema),
    revision: z.number().int().nonnegative(),
})
export type AlertSettings = z.infer<typeof alertSettingsSchema>

export const alertSettingsInputSchema = z.object({
    revision: z.number().int().nonnegative().optional(),
    serverEvaluation: z.boolean().optional(),
    timeZone: z.string().min(1).max(64).optional(),
    preferences: z.record(z.string(), z.union([z.boolean(), z.number(), z.string()])).optional(),
    noData: z.partialRecord(serverHostAlertRuleSchema, alertNoDataBehaviorSchema).optional(),
})
export type AlertSettingsInput = z.infer<typeof alertSettingsInputSchema>

export const alertIncidentSchema = z.object({
    nodeId: z.uuid().nullable(),
    nodeName: z.string(),
    rule: z.string(),
    state: alertStateSchema,
    episode: z.number().int().nonnegative(),
    since: timestamp.nullable(),
    value: z.number().nullable(),
    announced: z.boolean(),
})
export type AlertIncident = z.infer<typeof alertIncidentSchema>

export const ALERT_EVENT_TRANSITIONS = ['firing', 'resolved', 'reminder'] as const
export const ALERT_EVENT_REASONS = ['condition', 'no-data', 'snooze-expired'] as const
export const ALERT_SUPPRESSION_REASONS = [
    'snoozed',
    'quiet-hours',
    'maintenance',
    'cooldown',
    'recovery-disabled',
    'not-announced',
] as const

export const alertEventSchema = z.object({
    id: z.uuid(),
    nodeId: z.uuid().nullable(),
    nodeName: z.string(),
    rule: z.string(),
    episode: z.number().int().nonnegative(),
    transition: z.enum(ALERT_EVENT_TRANSITIONS),
    reason: z.enum(ALERT_EVENT_REASONS),
    at: timestamp,
    title: z.string(),
    body: z.string(),
    suppressedReason: z.enum(ALERT_SUPPRESSION_REASONS).nullable(),
    data: z.record(z.string(), z.unknown()).optional(),
})
export type AlertEvent = z.infer<typeof alertEventSchema>

export const alertOverviewSchema = z.object({
    incidents: z.array(alertIncidentSchema),
    events: z.array(alertEventSchema),
    mutes: z.array(alertMuteSchema),
    now: timestamp,
})
export type AlertOverview = z.infer<typeof alertOverviewSchema>

/** Channels a destination can be saved for. `push` is a reserved adapter slot without an implementation. */
export const NOTIFICATION_CHANNEL_IDS = ['discord', 'telegram', 'slack', 'email', 'ntfy', 'webhook'] as const
export const RESERVED_NOTIFICATION_CHANNEL_IDS = ['push'] as const
export const notificationChannelIdSchema = z.enum(NOTIFICATION_CHANNEL_IDS)
export type NotificationChannelId = z.infer<typeof notificationChannelIdSchema>
export type ReservedNotificationChannelId = (typeof RESERVED_NOTIFICATION_CHANNEL_IDS)[number]

/**
 * Default of the per-channel "Include likely cause" switch for a channel that has no stored setting yet. Email is on,
 * every other channel is off until the user turns it on (owner decision Q5).
 * @param channel Channel the switch belongs to.
 */
export function defaultIncludeLikelyCause(channel: NotificationChannelId): boolean {
    return channel === 'email'
}

export const NTFY_DEFAULT_SERVER = 'https://ntfy.sh'
export const WEBHOOK_HEADER_LIMIT = 5
export const WEBHOOK_SIGNATURE_HEADER = 'X-NodeStats-Signature'

export const ntfyDestinationSchema = z.strictObject({
    server: z.string().trim().max(512).optional(),
    topic: z
        .string()
        .trim()
        .regex(/^[A-Za-z0-9_-]{1,64}$/, 'Enter a valid ntfy topic.'),
    token: z
        .string()
        .trim()
        .regex(/^tk_[A-Za-z0-9]{10,64}$/, 'Enter a valid ntfy access token.')
        .optional(),
})
export type NtfyDestination = z.infer<typeof ntfyDestinationSchema>

export const webhookDestinationSchema = z.strictObject({
    url: z.string().trim().min(1).max(2048),
    secret: z.string().min(16).max(256).optional(),
    headers: z
        .array(z.strictObject({ name: z.string().trim().min(1).max(64), value: z.string().min(1).max(512) }))
        .max(WEBHOOK_HEADER_LIMIT)
        .optional(),
})
export type WebhookDestination = z.infer<typeof webhookDestinationSchema>

/** Public, versioned body of a generic webhook delivery. Receivers deduplicate on `id`. */
export const alertWebhookPayloadSchema = z.object({
    version: z.literal(1),
    id: z.string(),
    type: z.enum(['alert.firing', 'alert.resolved', 'alert.reminder', 'test']),
    at: timestamp,
    rule: z.string().nullable(),
    node: z.object({ id: z.uuid(), name: z.string() }).nullable(),
    title: z.string(),
    body: z.string(),
    data: z.record(z.string(), z.unknown()).optional(),
})
export type AlertWebhookPayload = z.infer<typeof alertWebhookPayloadSchema>

export type NotificationKind = AlertWebhookPayload['type']

/** One notification handed to a channel. Fields beyond the title and body feed structured providers. */
export type NotificationMessage = {
    title: string
    body: string
    kind: NotificationKind
    id: string
    at: number
    rule: string | null
    node: { id: string; name: string } | null
    data?: Record<string, unknown>
}

/** Secret-free description of a saved destination that may be shown in the UI. */
export type NotificationChannelSummary = { label: string }

/**
 * Contract every notification provider implements. `TContext` carries the host services a provider may use.
 * Providers never return or log secrets and throw a safe error for every failure.
 * `deliveryTarget` returns a stable, secret-free identity of the receiving endpoint that is used for rate limiting.
 */
export interface NotificationChannelContract<TConfig, TContext> {
    readonly id: NotificationChannelId | ReservedNotificationChannelId
    validateConfiguration(input: unknown): TConfig
    describe(config: TConfig): NotificationChannelSummary
    deliveryTarget(config: TConfig, context: TContext): string | Promise<string>
    send(config: TConfig, message: NotificationMessage, context: TContext): Promise<void>
}
