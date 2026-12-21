import {
    HARDWARE_HEALTH_ALERT_RULE_FAMILY,
    MEMORY_GROWTH_ALERT_RULE_FAMILY,
    alertDeliverySource,
    alertMuteRuleSchema,
    type AlertMute,
    type AlertMuteScope,
} from '@fullstack-starter/shared'
import {
    localAlertMuteKey,
    type AlertPreferences,
    type LocalAlertMute,
    type LocalAlertMuteScope,
} from '@fullstack-starter/shared/workspace-panel'

const nodeUuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

/** One active snooze as shown in the UI, merged from the device and the account. */
export type SnoozeEntry = {
    key: string
    scope: LocalAlertMuteScope
    mutedUntil: number
    serverId?: string
}

/**
 * Splits alerts by the source that delivers them to external channels, so exactly one source delivers each incident.
 * @param account Signed in account, if any.
 * @param serverEvaluation Whether the account enabled server evaluation.
 * @param alerts Alerts that passed the local notification rules.
 */
export function splitBySource<T extends { rule: string }>(
    account: string | undefined,
    serverEvaluation: boolean,
    alerts: readonly T[],
): { local: T[]; server: T[] } {
    const local: T[] = []
    const server: T[] = []
    for (const alert of alerts) {
        const source = alertDeliverySource({ account, serverEvaluation, rule: alert.rule })
        if (source === 'server') server.push(alert)
        else local.push(alert)
    }
    return { local, server }
}

/**
 * Keeps the preferences the server evaluator understands. Device only values such as snoozes are left out.
 * @param rules Local alert preferences.
 */
export function serverPreferences(rules: AlertPreferences): Record<string, boolean | number | string> {
    return Object.fromEntries(
        Object.entries(rules).filter(
            (entry): entry is [string, boolean | number | string] => typeof entry[1] !== 'object',
        ),
    )
}

/**
 * Translates a local snooze scope to a scope the account API accepts.
 * @param scope Local scope. Nodes that are not account nodes, such as this machine before pairing, have no account scope.
 */
export function toServerScope(scope: LocalAlertMuteScope): AlertMuteScope | undefined {
    switch (scope.kind) {
        case 'account':
            return { kind: 'account' }
        case 'node':
            return nodeUuid.test(scope.nodeId) ? { kind: 'node', nodeId: scope.nodeId.toLowerCase() } : undefined
        case 'rule':
            return alertMuteRuleSchema.safeParse(scope.rule).success ? { kind: 'rule', rule: scope.rule } : undefined
        default: {
            const unreachable: never = scope
            return unreachable
        }
    }
}

/**
 * Merges the device and account snoozes that are still active. A scope present on both sides keeps the later end.
 * @param local Snoozes saved on this device.
 * @param server Snoozes saved on the account.
 * @param now Epoch milliseconds.
 */
export function mergeSnoozes(
    local: readonly LocalAlertMute[],
    server: readonly AlertMute[],
    now: number,
): SnoozeEntry[] {
    const entries = new Map<string, SnoozeEntry>()
    const add = (scope: LocalAlertMuteScope, mutedUntil: string, serverId?: string) => {
        const until = Date.parse(mutedUntil)
        if (!(until > now)) return
        const key = localAlertMuteKey(scope)
        const existing = entries.get(key)
        entries.set(key, {
            key,
            scope,
            mutedUntil: Math.max(until, existing?.mutedUntil ?? 0),
            serverId: serverId ?? existing?.serverId,
        })
    }
    for (const mute of local) add(mute.scope, mute.mutedUntil)
    for (const mute of server) add(mute.scope, mute.mutedUntil, mute.id)
    return [...entries.values()].sort((a, b) => a.mutedUntil - b.mutedUntil)
}

/** Node that can be snoozed. Aliases are other identifiers of the same machine. */
export type SnoozeNode = { id: string; name: string; aliases?: string[] }

/** Entries of one target as one line in the snooze list. */
export type SnoozeRow = { key: string; label: string; mutedUntil: number; entries: SnoozeEntry[] }

/** Rule keys that can be snoozed and the labels shown for them. */
export const SNOOZE_RULE_LABELS: Readonly<Record<string, string>> = {
    offline: 'Node offline',
    cpu: 'CPU usage',
    gpu: 'GPU usage',
    memory: 'RAM usage',
    disk: 'Storage usage',
    upload: 'Network upload',
    download: 'Network download',
    restarts: 'Workload restarts',
    [MEMORY_GROWTH_ALERT_RULE_FAMILY]: 'Sustained memory growth',
    [HARDWARE_HEALTH_ALERT_RULE_FAMILY]: 'Hardware health',
}

/** Names a rule key that {@link SNOOZE_RULE_LABELS} does not know, for example the key of a rule template. */
export type RuleNamer = (rule: string) => string

const keepRuleKey: RuleNamer = (rule) => rule

function snoozeLabel(scope: LocalAlertMuteScope, owner: SnoozeNode | undefined, nameRule: RuleNamer): string {
    switch (scope.kind) {
        case 'account':
            return 'All alerts'
        case 'rule':
            return SNOOZE_RULE_LABELS[scope.rule] ?? nameRule(scope.rule)
        case 'node':
            return owner?.name ?? 'Unknown node'
        default: {
            const unreachable: never = scope
            return unreachable
        }
    }
}

/**
 * Groups snoozes into list rows. The identifiers of one machine share a row so that a machine is listed once.
 * @param entries Active snoozes.
 * @param nodes Nodes with their alias identifiers.
 * @param nameRule Names the rules of the templates, the rule key is shown without it.
 */
export function snoozeRows(
    entries: readonly SnoozeEntry[],
    nodes: readonly SnoozeNode[],
    nameRule: RuleNamer = keepRuleKey,
): SnoozeRow[] {
    const owners = new Map<string, SnoozeNode>()
    for (const node of nodes) for (const id of [node.id, ...(node.aliases ?? [])]) owners.set(id.toLowerCase(), node)
    const rows = new Map<string, SnoozeRow>()
    for (const entry of entries) {
        const { scope } = entry
        const owner = scope.kind === 'node' ? owners.get(scope.nodeId.toLowerCase()) : undefined
        const key = owner ? 'node:' + owner.id : entry.key
        const row = rows.get(key) ?? { key, label: snoozeLabel(scope, owner, nameRule), mutedUntil: 0, entries: [] }
        row.entries.push(entry)
        row.mutedUntil = Math.max(row.mutedUntil, entry.mutedUntil)
        rows.set(key, row)
    }
    return [...rows.values()].sort((a, b) => a.mutedUntil - b.mutedUntil)
}
