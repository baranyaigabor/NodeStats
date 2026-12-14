import {
    DEFAULT_ALERT_NO_DATA,
    nodeOnlineTimeoutMs,
    type AlertNoDataBehavior,
    type AlertState,
    type ServerHostAlertRule,
} from '@fullstack-starter/shared'
import type { AlertPreferences } from '@fullstack-starter/shared/workspace-panel'
import type { AlertObservation, AlertRuleParams } from './state-machine.js'

export const EVALUATION_INTERVAL_MS = 5_000
export const MAX_EVALUATION_GAP_MS = 60_000
export const MIN_SAMPLE_GAP_MS = 3_000
export const DEFAULT_SAMPLE_GAP_MS = 25_000
export const SAMPLE_CLOCK_SKEW_MS = 5_000
export const PERCENT_RECOVERY_MARGIN = 5
export const RATE_RECOVERY_FACTOR = 0.95
const BYTES_PER_MEBIBYTE = 1024 ** 2
const MILLISECONDS_PER_SECOND = 1000

/** Latest readings of a node as the evaluator sees them. Rates are bytes per second, the others percent. */
export type HostReadings = {
    cpu: number | null
    gpu: number | null
    memory: number | null
    storage: number | null
    upload: number | null
    download: number | null
}

export type HostNodeSnapshot = {
    id: string
    name: string
    lastSeen: number | null
    sampleAt: number | null
    refreshIntervalMs: number | null
    readings: HostReadings
}

type MetricRule = Exclude<ServerHostAlertRule, 'offline'>

type MetricDefinition = {
    reading: keyof HostReadings
    rate: boolean
    threshold: (preferences: AlertPreferences) => number
    label: string
}

const metricDefinitions: Record<MetricRule, MetricDefinition> = {
    cpu: { reading: 'cpu', rate: false, threshold: (p) => p.threshold, label: 'CPU' },
    gpu: { reading: 'gpu', rate: false, threshold: (p) => p.threshold, label: 'GPU' },
    memory: { reading: 'memory', rate: false, threshold: (p) => p.threshold, label: 'RAM' },
    disk: { reading: 'storage', rate: false, threshold: (p) => p.diskThreshold, label: 'Disk used' },
    upload: { reading: 'upload', rate: true, threshold: (p) => p.uploadThreshold, label: 'Upload' },
    download: { reading: 'download', rate: true, threshold: (p) => p.downloadThreshold, label: 'Download' },
}

/**
 * Lists the host rules a preference set enables for server evaluation.
 * @param preferences Normalized alert preferences of the account.
 */
export function enabledHostRules(preferences: AlertPreferences): ServerHostAlertRule[] {
    const rules: ServerHostAlertRule[] = []
    if (preferences.offline) rules.push('offline')
    if (preferences.cpu) rules.push('cpu')
    if (preferences.gpu) rules.push('gpu')
    if (preferences.memory) rules.push('memory')
    if (preferences.disk) rules.push('disk')
    if (preferences.upload) rules.push('upload')
    if (preferences.download) rules.push('download')
    return rules
}

/**
 * Resolves the pending duration, the allowed evaluation gap and the no-data behavior of a host rule.
 * @param rule Host rule key.
 * @param preferences Normalized alert preferences of the account.
 * @param noData Per rule overrides of the no-data behavior.
 */
export function hostRuleParams(
    rule: ServerHostAlertRule,
    preferences: AlertPreferences,
    noData: Partial<Record<ServerHostAlertRule, AlertNoDataBehavior>>,
): AlertRuleParams {
    const seconds = rule === 'offline' ? preferences.offlineSeconds : preferences.durationSeconds
    return {
        forDurationMs: seconds * MILLISECONDS_PER_SECOND,
        maxGapMs: MAX_EVALUATION_GAP_MS,
        noData: noData[rule] ?? DEFAULT_ALERT_NO_DATA[rule],
    }
}

function sampleGapMs(node: HostNodeSnapshot): number {
    return node.refreshIntervalMs ? Math.max(MIN_SAMPLE_GAP_MS, node.refreshIntervalMs * 3) : DEFAULT_SAMPLE_GAP_MS
}

function sampleFresh(node: HostNodeSnapshot, now: number): boolean {
    if (node.sampleAt === null) return false
    return now - node.sampleAt <= sampleGapMs(node) && node.sampleAt <= now + SAMPLE_CLOCK_SKEW_MS
}

function validReading(value: number | null, rate: boolean): value is number {
    if (value === null || !Number.isFinite(value) || value < 0) return false
    return rate || value <= 100
}

function formatReading(value: number, rate: boolean): string {
    return rate ? (value / BYTES_PER_MEBIBYTE).toFixed(1) + ' MiB/s' : Math.round(value) + '%'
}

function observeOffline(node: HostNodeSnapshot, now: number): AlertObservation {
    if (node.lastSeen === null) return { kind: 'unknown', at: now }
    const silentMs = now - node.lastSeen
    const offline = silentMs >= nodeOnlineTimeoutMs(node.refreshIntervalMs)
    const seconds = Math.max(0, Math.round(silentMs / MILLISECONDS_PER_SECOND))
    return offline
        ? { kind: 'breached', at: now, detail: 'Stopped reporting ' + seconds + ' s ago.' }
        : { kind: 'healthy', at: now, detail: 'Reporting resumed.' }
}

function observeMetric(
    rule: MetricRule,
    node: HostNodeSnapshot,
    preferences: AlertPreferences,
    previous: AlertState,
    now: number,
): AlertObservation {
    const definition = metricDefinitions[rule]
    const raw = node.readings[definition.reading]
    if (!sampleFresh(node, now) || !validReading(raw, definition.rate)) return { kind: 'unknown', at: now }
    const value = definition.rate ? raw / BYTES_PER_MEBIBYTE : raw
    const threshold = definition.threshold(preferences)
    const reading = formatReading(raw, definition.rate)
    const detail = definition.label + ' ' + reading + ' (limit ' + threshold + (definition.rate ? ' MiB/s' : '%') + ').'
    if (value >= threshold) return { kind: 'breached', at: now, value, detail }
    const boundary = definition.rate ? threshold * RATE_RECOVERY_FACTOR : threshold - PERCENT_RECOVERY_MARGIN
    const holding = previous === 'firing' && value > boundary
    return { kind: holding ? 'hold' : 'healthy', at: now, value, detail }
}

/**
 * Evaluates one host rule on one node and returns its observation.
 * Unknown means the data cannot prove either state, for example a stale sample or a node that never reported.
 * @param rule Host rule key.
 * @param node Latest node snapshot.
 * @param preferences Normalized alert preferences of the account.
 * @param previous State of the incident before this evaluation, used for the recovery hysteresis.
 * @param now Epoch milliseconds of the evaluation.
 */
export function observeHostRule(
    rule: ServerHostAlertRule,
    node: HostNodeSnapshot,
    preferences: AlertPreferences,
    previous: AlertState,
    now: number,
): AlertObservation {
    return rule === 'offline' ? observeOffline(node, now) : observeMetric(rule, node, preferences, previous, now)
}
