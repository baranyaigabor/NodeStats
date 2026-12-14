import {
    BENCHMARK_CANCEL_GRACE_MS,
    BENCHMARK_COMPARE_MAX_RUNS,
    BENCHMARK_RUN_BUDGET_MS,
    type BenchmarkCase,
    type BenchmarkComparison,
    type BenchmarkIoMode,
    type BenchmarkMetricDirection,
    type BenchmarkRun,
    type BenchmarkRunState,
    type BenchmarkReportedSettings,
    type BenchmarkRunReport,
} from '@fullstack-starter/shared'
import { formatBytes, formatDuration } from '../operation-format'

/** Time between two reads of the history while a run is queued or running. */
export const ACTIVE_POLL_MS = 2_000

/** Time between two reads of the history while nothing runs. */
export const IDLE_POLL_MS = 15_000

/** How the progress of an active run is described. */
export type RunProgress = {
    phase: 'queued' | 'running' | 'cancelling'
    fraction: number | null
    label: string
}

/** One bar of the comparison chart. */
export type ComparisonBar = {
    runId: string
    value: number | null
    text: string
    widthPercent: number
    best: boolean
}

/** The bars of one metric, in the order of the compared runs. */
export type ComparisonGroup = {
    key: string
    title: string
    unit: string
    direction: BenchmarkMetricDirection
    bars: ComparisonBar[]
}

const STATUS_LABELS: Record<BenchmarkRunState, string> = {
    queued: 'Queued',
    running: 'Running',
    succeeded: 'Succeeded',
    failed: 'Failed',
    cancelled: 'Cancelled',
    expired: 'Expired',
}

const CASE_LOAD: Record<BenchmarkCase, string> = {
    cpu: 'CPU: keeps every selected thread busy with arithmetic.',
    memory: 'Memory: allocates and touches test memory.',
    disk: 'Disk: writes and reads a temporary test file on the host.',
}

/** True while a run is queued or running. */
export function isRunActive(status: BenchmarkRunState): boolean {
    return status === 'queued' || status === 'running'
}

/** The run of the history that is queued or running, if any. */
export function activeRunOf(runs: readonly BenchmarkRun[]): BenchmarkRun | undefined {
    return runs.find((run) => isRunActive(run.status))
}

/**
 * How long to wait before the history is read again.
 * @param runs The history as last read.
 * @param hidden Whether the page is in a background tab.
 * @returns The delay, or `null` when nothing should be read now.
 */
export function pollDelayMs(runs: readonly BenchmarkRun[], hidden: boolean): number | null {
    if (hidden) return null
    return activeRunOf(runs) ? ACTIVE_POLL_MS : IDLE_POLL_MS
}

/** The word for a run status. */
export function statusLabel(status: BenchmarkRunState): string {
    return STATUS_LABELS[status]
}

/** Formats a metric value with a precision that fits its size. */
export function formatMetric(value: number, unit: string): string {
    const digits = Math.abs(value) >= 100 ? 0 : Math.abs(value) >= 10 ? 1 : 2
    const text = Number(value.toFixed(digits)).toLocaleString('en-US', { maximumFractionDigits: digits })
    return unit ? `${text} ${unit}` : text
}

/**
 * Describes where an active run stands. A run that has not started has no fraction, a running run shows how
 * much of its time budget is used (it may finish earlier), and a run that was asked to stop says so.
 * @param run The active run.
 * @param nowMs The current time.
 */
export function runProgress(run: BenchmarkRun, nowMs: number): RunProgress {
    if (run.cancelRequested) {
        return {
            phase: 'cancelling',
            fraction: null,
            label: `Stop requested: waiting for the agent to confirm that the run has stopped, at most ${formatDuration(BENCHMARK_CANCEL_GRACE_MS)}`,
        }
    }
    if (run.status !== 'running' || !run.startedAt) {
        return { phase: 'queued', fraction: null, label: 'Waiting for the agent to pick the run up' }
    }
    const elapsed = Math.max(0, nowMs - Date.parse(run.startedAt))
    const fraction = Math.min(1, elapsed / run.maxDurationMs)
    return {
        phase: 'running',
        fraction,
        label: `Running for ${formatDuration(elapsed)} of at most ${formatDuration(run.maxDurationMs)}`,
    }
}

function unreportedText(status: BenchmarkRunState): string {
    if (isRunActive(status)) return 'In progress'
    return status === 'succeeded'
        ? 'Finished, the numbers follow with the next report of the agent'
        : 'No result reported'
}

function completedTests(report: BenchmarkRunReport): string {
    const ok = report.cases.filter((result) => result.status === 'ok').length
    return `${ok} of ${report.cases.length} tests completed`
}

/**
 * One line on how a finished run ended: its failure reason or how many tests passed. A run the agent confirmed
 * as stopped says so and keeps the tests it completed; a run the agent never confirmed keeps the reason of the
 * server.
 */
export function outcomeText(run: BenchmarkRun): string {
    if (run.status === 'cancelled' && run.failure?.code === 'cancelledByUser' && run.report?.status === 'cancelled') {
        return `Cancelled, the agent confirmed that the run stopped (${completedTests(run.report)})`
    }
    if (run.failure) return run.failure.message
    if (!run.report) return unreportedText(run.status)
    return completedTests(run.report)
}

/** The first figure of each completed test, for the history row. */
export function headlineMetrics(run: BenchmarkRun, limit = 3): string[] {
    const lines: string[] = []
    for (const result of run.report?.cases ?? []) {
        const metric = result.status === 'ok' ? result.metrics?.[0] : undefined
        if (metric) lines.push(`${result.case} ${metric.name} ${formatMetric(metric.value, metric.unit)}`)
    }
    return lines.slice(0, limit)
}

/** The settings of a run in one line. */
export function settingsSummary(settings: BenchmarkReportedSettings): string {
    const parts: string[] = []
    if (settings.cases) parts.push(settings.cases.join(', '))
    if (settings.threads !== undefined)
        parts.push(`${settings.threads} ${settings.threads === 1 ? 'thread' : 'threads'}`)
    if (settings.memoryBytes !== undefined) parts.push(`${formatBytes(settings.memoryBytes)} memory`)
    if (settings.diskBytes !== undefined) parts.push(`${formatBytes(settings.diskBytes)} disk file`)
    if (settings.blockBytes !== undefined) parts.push(`${formatBytes(settings.blockBytes)} blocks`)
    if (settings.randomReads !== undefined) parts.push(`${settings.randomReads.toLocaleString('en-US')} random reads`)
    return parts.length > 0 ? parts.join(' · ') : 'Standard settings'
}

/** How a disk test reached the device: directly, or buffered through the page cache. */
export function ioModeText(mode: BenchmarkIoMode): string {
    if (mode.directIo) return `direct I/O (${mode.method})`
    return `buffered (${mode.fallbackReason ?? mode.method})`
}

/** How the disk test of a run reached the device, or `null` when the run had no disk test. */
export function ioModeLabel(run: BenchmarkRun): string | null {
    const mode = run.report?.cases.find((result) => result.case === 'disk')?.ioMode
    return mode ? ioModeText(mode) : null
}

/**
 * The lines the confirmation dialog states before a run starts: how long it may take, what load it puts on
 * the host and what stopping it means.
 * @param nodeName Display name of the host.
 * @param cases The tests that will run.
 */
export function loadStatement(nodeName: string, cases: readonly BenchmarkCase[]): string[] {
    return [
        `This starts a benchmark on ${nodeName} that runs for at most ${formatDuration(BENCHMARK_RUN_BUDGET_MS)}.`,
        ...cases.map((name) => CASE_LOAD[name]),
        'Other workloads on the host may slow down while it runs, so the figures are not a measure of idle capacity.',
        `A run that has not started yet is cancelled at once. The agent stops a run it already started and confirms it, which takes a few seconds, and what it measured until then is kept. Without that confirmation the run is marked cancelled, unconfirmed, after ${formatDuration(BENCHMARK_CANCEL_GRACE_MS)} and the figures the agent still delivers later are kept.`,
    ]
}

/** Adds or removes a run from the selection, never beyond the number one comparison accepts. */
export function toggleRun(
    selected: readonly string[],
    runId: string,
    limit: number = BENCHMARK_COMPARE_MAX_RUNS,
): string[] {
    if (selected.includes(runId)) return selected.filter((id) => id !== runId)
    return selected.length >= limit ? [...selected] : [...selected, runId]
}

/** True when the run has a result that can enter a comparison. */
export function canCompare(run: BenchmarkRun): boolean {
    return run.status === 'succeeded' && run.report !== null
}

/** Why a run cannot enter a comparison, or `undefined` when it can. */
export function compareBlockedReason(run: BenchmarkRun): string | undefined {
    if (canCompare(run)) return undefined
    return run.status === 'succeeded'
        ? 'The numbers of this run have not arrived yet'
        : 'Only successful runs can be compared'
}

/**
 * The ids of the two newest successful runs that share a test version, newest first, to start a comparison with.
 * A newer run whose version has no partner is skipped, so the default is always a comparable pair.
 */
export function latestComparablePair(runs: readonly BenchmarkRun[]): string[] {
    const usable = runs.filter(canCompare)
    for (const [index, run] of usable.entries()) {
        const partner = usable.slice(index + 1).find((other) => other.testVersion === run.testVersion)
        if (partner) return [run.id, partner.id]
    }
    return []
}

/** Why a comparison cannot be drawn, or `null` when it can. */
export function incomparableMessage(comparison: BenchmarkComparison): string | null {
    switch (comparison.reason) {
        case null:
            return null
        case 'noResults':
            return 'None of the selected runs has a result to compare.'
        case 'testVersion':
            return `These runs used different test versions (${comparison.versions.join(', ')}), so their results are not comparable.`
        case 'tooFewRuns':
            return 'Select at least two successful runs of the same test version.'
        default: {
            const unreachable: never = comparison.reason
            return unreachable
        }
    }
}

/** What differs between the compared runs and may explain a difference in the figures. */
export function differenceNotes(comparison: BenchmarkComparison): string[] {
    const notes: string[] = []
    if (comparison.differingSettings.length > 0) {
        notes.push(`Settings differ between the runs: ${comparison.differingSettings.join(', ')}.`)
    }
    if (comparison.mixedIoModes) {
        notes.push('Some runs read the disk through the page cache, so their disk figures may reflect memory speed.')
    }
    return notes
}

/**
 * The bars of the comparison chart. Every bar is as long as its value relative to the largest of its metric,
 * a missing value has no bar, and the best value is marked only where a better direction is known.
 */
export function comparisonGroups(comparison: BenchmarkComparison): ComparisonGroup[] {
    return comparison.metrics.map((metric) => {
        const measured = metric.values.flatMap((entry) => (entry.value === null ? [] : [entry.value]))
        const largest = Math.max(0, ...measured.map(Math.abs))
        return {
            key: `${metric.case}:${metric.name}:${metric.unit}`,
            title: `${metric.case} · ${metric.name}`,
            unit: metric.unit,
            direction: metric.direction,
            bars: metric.values.map((entry) => ({
                runId: entry.runId,
                value: entry.value,
                text: entry.value === null ? 'no figure' : formatMetric(entry.value, metric.unit),
                widthPercent: entry.value === null || largest === 0 ? 0 : (Math.abs(entry.value) / largest) * 100,
                best: metric.bestRunId === entry.runId,
            })),
        }
    })
}
