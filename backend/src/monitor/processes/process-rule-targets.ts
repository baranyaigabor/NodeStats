import {
    PROCESS_ALERT_RULE_PREFIX,
    WATCHED_PROCESSES_LIMIT,
    WatchedProcessesPayloadSchema,
    computeSectionState,
    nodeOnlineTimeoutMs,
    type AlertNoDataBehavior,
    type ProcessRuleKind,
    type SectionFreshnessInput,
    type WatchedProcessEntry,
} from '@fullstack-starter/shared'
import type { AlertTarget } from '../alerts/alert-types.js'
import type { AlertObservation } from '../alerts/state-machine.js'
import { ruleIdOfTemplateKey } from '../event-support/rule-incidents.js'

/** Longest pause between two observations of a process incident before its pending window restarts. */
export const PROCESS_RULE_MAX_GAP_MS = 300_000

/** Maximum restart event timestamps retained per rule. */
export const MAX_RESTART_EVENTS = 500

const MS_PER_MINUTE = 60_000
const KIB = 1024
const MIB = 1024 ** 2
const GIB = 1024 ** 3

/** Compact persisted restart counting state stored in `monitor_process_rule.restart_timestamps`. */
export type RestartState = {
    lastCollectedAt: string | null
    events: number[]
}

/** A process alert rule as the evaluator needs it. */
export type ProcessRuleSpec = {
    id: string
    nodeId: string
    processName: string
    kind: ProcessRuleKind
    threshold: number | null
    durationMinutes: number
    noData: AlertNoDataBehavior
    confirmed: boolean
    seenAt: Date | null
    restartState: RestartState
}

/** Latest node online metadata and `watchedProcesses` section row for one node. */
export type ProcessNodeSectionFacts = {
    nodeId: string
    nodeName: string
    platform: string
    lastSeen: Date | null
    refreshIntervalMs: number | null
    section: SectionFreshnessInput | null
    payload: unknown
}

/** Result of evaluating a single process rule at a given instant. */
export type ProcessRuleEvaluation = {
    target: AlertTarget | null
    markSeenAt: Date | null
    nextRestartState: RestartState | null
}

/** Empty restart counting state. */
export const EMPTY_RESTART_STATE: RestartState = { lastCollectedAt: null, events: [] }

/**
 * Parses persisted `restart_timestamps` JSON safely, tolerating both the object shape
 * `{ lastCollectedAt, events }` and a plain array of epoch milliseconds.
 */
export function parseRestartState(raw: unknown): RestartState {
    if (Array.isArray(raw)) {
        const events = raw.filter((item): item is number => typeof item === 'number' && Number.isFinite(item))
        return { lastCollectedAt: null, events: events.slice(-MAX_RESTART_EVENTS) }
    }
    if (raw && typeof raw === 'object') {
        const record = raw as { lastCollectedAt?: unknown; events?: unknown }
        const lastCollectedAt =
            typeof record.lastCollectedAt === 'string' && Number.isFinite(Date.parse(record.lastCollectedAt))
                ? record.lastCollectedAt
                : null
        const events = Array.isArray(record.events)
            ? record.events.filter((item): item is number => typeof item === 'number' && Number.isFinite(item))
            : []
        return { lastCollectedAt, events: events.slice(-MAX_RESTART_EVENTS) }
    }
    return { lastCollectedAt: null, events: [] }
}

/** Builds the alert engine rule key for a process alert rule on its node. */
export function processRuleKey(ruleId: string, nodeId: string): string {
    return `${PROCESS_ALERT_RULE_PREFIX}${ruleId}:${nodeId}`
}

/** Reads the rule id out of a process alert rule key, or null for other keys. */
export function processRuleIdOfKey(key: string): string | null {
    return ruleIdOfTemplateKey(PROCESS_ALERT_RULE_PREFIX, key)
}

/** Builds the human-readable rule label (always naming the watched process). */
export function processRuleLabel(rule: Pick<ProcessRuleSpec, 'kind' | 'processName'>): string {
    switch (rule.kind) {
        case 'notRunning':
            return `Process · ${rule.processName}`
        case 'cpuAbove':
            return `Process CPU · ${rule.processName}`
        case 'memoryAbove':
            return `Process memory · ${rule.processName}`
        case 'restarting':
            return `Process restarts · ${rule.processName}`
        default: {
            const unreachable: never = rule.kind
            return unreachable
        }
    }
}

/** Formats memory bytes into a compact human-readable string. */
export function formatBytesCompact(bytes: number): string {
    if (bytes >= GIB) return `${(bytes / GIB).toFixed(1)} GiB`
    if (bytes >= MIB) return `${(bytes / MIB).toFixed(1)} MiB`
    if (bytes >= KIB) return `${(bytes / KIB).toFixed(1)} KiB`
    return `${Math.round(bytes)} B`
}

function isCaseInsensitivePlatform(platform: string): boolean {
    const normalized = platform.toLowerCase()
    return normalized === 'macos' || normalized === 'darwin' || normalized === 'windows' || normalized === 'win32'
}

/**
 * Finds the entry matching `processName` in a `watchedProcesses` snapshot.
 * Exact match runs first; case-insensitive fallback applies only on macOS and Windows.
 */
export function findWatchedEntry(
    processes: readonly WatchedProcessEntry[],
    processName: string,
    platform: string,
): WatchedProcessEntry | null {
    const exact = processes.find((entry) => entry.name === processName)
    if (exact) return exact
    if (!isCaseInsensitivePlatform(platform)) return null
    const lower = processName.toLowerCase()
    return processes.find((entry) => entry.name.toLowerCase() === lower) ?? null
}

/**
 * Checks node online freshness and `watchedProcesses` section freshness, validity, and completeness.
 * Returns the matched entry and section collection timestamp, or null when data cannot be trusted.
 */
export function readCurrentProcessSnapshot(
    facts: ProcessNodeSectionFacts,
    processName: string,
    now: number,
): { entry: WatchedProcessEntry; collectedAt: Date } | null {
    if (!facts.lastSeen) return null
    if (now - facts.lastSeen.getTime() >= nodeOnlineTimeoutMs(facts.refreshIntervalMs)) return null
    if (!facts.section || computeSectionState(facts.section, now) !== 'current') return null
    if (!facts.section.collectedAt) return null
    const parsed = WatchedProcessesPayloadSchema.safeParse(facts.payload)
    if (!parsed.success || !parsed.data.complete) return null
    const entry = findWatchedEntry(parsed.data.processes, processName, facts.platform)
    if (!entry) return null
    return { entry, collectedAt: facts.section.collectedAt }
}

/**
 * Accumulates `starts` deltas from a newer `watchedProcesses` snapshot into a sliding window of timestamps.
 * Repeated evaluations of the same `collectedAt` snapshot never double-count restarts.
 */
export function advanceRestartState(
    previous: RestartState,
    entry: WatchedProcessEntry,
    collectedAt: Date,
    windowMinutes: number,
    now: number,
): { state: RestartState; changed: boolean } {
    const cutoff = now - windowMinutes * MS_PER_MINUTE
    const pruned = previous.events.filter((ts) => ts > cutoff)
    const collectedAtMs = collectedAt.getTime()
    const prevMs = previous.lastCollectedAt ? Date.parse(previous.lastCollectedAt) : NaN
    const isNewSnapshot = !Number.isFinite(prevMs) || collectedAtMs > prevMs

    if (!isNewSnapshot) {
        if (pruned.length !== previous.events.length) {
            return { state: { lastCollectedAt: previous.lastCollectedAt, events: pruned }, changed: true }
        }
        return { state: previous, changed: false }
    }

    const nextEvents = [...pruned]
    if (entry.starts > 0 && collectedAtMs > cutoff) {
        const additions = Math.min(entry.starts, MAX_RESTART_EVENTS)
        for (let i = 0; i < additions; i += 1) nextEvents.push(collectedAtMs)
    }
    const capped =
        nextEvents.length > MAX_RESTART_EVENTS
            ? nextEvents.sort((a, b) => a - b).slice(-MAX_RESTART_EVENTS)
            : nextEvents
    return {
        state: { lastCollectedAt: collectedAt.toISOString(), events: capped },
        changed: true,
    }
}

function buildTarget(
    rule: ProcessRuleSpec,
    facts: ProcessNodeSectionFacts,
    observation: AlertObservation,
): AlertTarget {
    const forDurationMs = rule.kind === 'restarting' ? 0 : rule.durationMinutes * MS_PER_MINUTE
    return {
        rule: processRuleKey(rule.id, rule.nodeId),
        nodeId: facts.nodeId,
        nodeName: facts.nodeName,
        ruleName: processRuleLabel(rule),
        params: {
            forDurationMs,
            maxGapMs: PROCESS_RULE_MAX_GAP_MS,
            noData: rule.noData,
        },
        observe: () => observation,
    }
}

/**
 * Evaluates a single process alert rule against the node's latest `watchedProcesses` snapshot.
 *
 * - Offline node, stale/missing/denied section, `complete !== true`, or absent watch entry always emits `unknown`
 *   so the engine applies `noData` (default `'keep'`) and never falsely fires `notRunning`.
 * - For `notRunning`, zero instances only fires when `seenAt != null` or `confirmed === true` (typo guard).
 *   When `instances > 0` and `seenAt === null`, `markSeenAt` is returned so the worker persists it.
 */
export function evaluateProcessRule(
    rule: ProcessRuleSpec,
    facts: ProcessNodeSectionFacts | undefined,
    now: number,
): ProcessRuleEvaluation {
    const nodeFacts: ProcessNodeSectionFacts = facts ?? {
        nodeId: rule.nodeId,
        nodeName: '',
        platform: '',
        lastSeen: null,
        refreshIntervalMs: null,
        section: null,
        payload: null,
    }
    const snapshot = readCurrentProcessSnapshot(nodeFacts, rule.processName, now)
    if (!snapshot) {
        return {
            target: buildTarget(rule, nodeFacts, { kind: 'unknown', at: now }),
            markSeenAt: null,
            nextRestartState: null,
        }
    }

    const { entry, collectedAt } = snapshot
    const markSeenAt = entry.instances > 0 && rule.seenAt === null ? collectedAt : null
    const seen = rule.seenAt !== null || markSeenAt !== null

    switch (rule.kind) {
        case 'notRunning': {
            if (entry.instances > 0) {
                const noun = entry.instances === 1 ? 'instance' : 'instances'
                return {
                    target: buildTarget(rule, nodeFacts, {
                        kind: 'healthy',
                        at: now,
                        value: entry.instances,
                        detail: `\`${rule.processName}\` is running (${entry.instances} ${noun}).`,
                    }),
                    markSeenAt,
                    nextRestartState: null,
                }
            }
            if (!seen && !rule.confirmed) {
                // Typo guard: never fire notRunning until observed running once or confirmed by the user.
                return { target: null, markSeenAt: null, nextRestartState: null }
            }
            return {
                target: buildTarget(rule, nodeFacts, {
                    kind: 'breached',
                    at: now,
                    value: 0,
                    detail: `\`${rule.processName}\` is not running.`,
                }),
                markSeenAt: null,
                nextRestartState: null,
            }
        }
        case 'cpuAbove': {
            const threshold = rule.threshold ?? 90
            const cpuRounded = Math.round(entry.cpu * 10) / 10
            const breached = entry.cpu >= threshold
            const comparison = breached ? 'above' : 'at'
            return {
                target: buildTarget(rule, nodeFacts, {
                    kind: breached ? 'breached' : 'healthy',
                    at: now,
                    value: entry.cpu,
                    detail: `\`${rule.processName}\` CPU ${comparison === 'above' ? `above ${threshold}% (${cpuRounded}%)` : `${cpuRounded}% (limit ${threshold}%)`}.`,
                }),
                markSeenAt,
                nextRestartState: null,
            }
        }
        case 'memoryAbove': {
            const threshold = rule.threshold ?? GIB
            const breached = entry.memory >= threshold
            return {
                target: buildTarget(rule, nodeFacts, {
                    kind: breached ? 'breached' : 'healthy',
                    at: now,
                    value: entry.memory,
                    detail: breached
                        ? `\`${rule.processName}\` memory above ${formatBytesCompact(threshold)} (${formatBytesCompact(entry.memory)}).`
                        : `\`${rule.processName}\` memory ${formatBytesCompact(entry.memory)} (limit ${formatBytesCompact(threshold)}).`,
                }),
                markSeenAt,
                nextRestartState: null,
            }
        }
        case 'restarting': {
            const threshold = rule.threshold ?? 3
            const advanced = advanceRestartState(rule.restartState, entry, collectedAt, rule.durationMinutes, now)
            const count = advanced.state.events.length
            const noun = count === 1 ? 'time' : 'times'
            const breached = count >= threshold
            return {
                target: buildTarget(rule, nodeFacts, {
                    kind: breached ? 'breached' : 'healthy',
                    at: now,
                    value: count,
                    detail: `\`${rule.processName}\` restarted ${count} ${noun} in ${rule.durationMinutes} min (limit ${threshold}).`,
                }),
                markSeenAt,
                nextRestartState: advanced.changed ? advanced.state : null,
            }
        }
        default: {
            const unreachable: never = rule.kind
            return unreachable
        }
    }
}

export { WATCHED_PROCESSES_LIMIT }
