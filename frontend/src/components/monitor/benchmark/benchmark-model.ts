import {
    BENCHMARK_COMPARE_MAX_RUNS,
    type BenchmarkCase,
    type BenchmarkComparison,
    type BenchmarkIoMode,
    type BenchmarkMetricDirection,
    type BenchmarkRun,
    type BenchmarkRunStatus,
    type BenchmarkSettings,
} from '@fullstack-starter/shared'

/** Time budgets the start dialog offers. */
export const DURATION_CHOICES = [
    { ms: 60_000, label: '1 minute' },
    { ms: 120_000, label: '2 minutes' },
    { ms: 300_000, label: '5 minutes' },
    { ms: 600_000, label: '10 minutes' },
] as const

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

const STATUS_LABELS: Record<BenchmarkRunStatus, string> = {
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

const UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB'] as const

/** True while a run is queued or running. */
export function isRunActive(status: BenchmarkRunStatus): boolean {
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
export function statusLabel(status: BenchmarkRunStatus): string {
    return STATUS_LABELS[status]
}

/** Formats a duration the way people read it: `45 s`, `2 min 5 s`. */
export function formatDuration(ms: number): string {
    const seconds = Math.max(0, Math.round(ms / 1000))
    if (seconds < 60) return `${seconds} s`
    const rest = seconds % 60
    return rest === 0 ? `${Math.floor(seconds / 60)} min` : `${Math.floor(seconds / 60)} min ${rest} s`
}

/** Formats a byte count in binary units. */
export function formatBytes(bytes: number): string {
    let value = bytes
    let unit = 0
    while (value >= 1024 && unit < UNITS.length - 1) {
        value /= 1024
        unit += 1
    }
    const digits = value >= 100 || unit === 0 ? 0 : value >= 10 ? 1 : 2
    return `${Number(value.toFixed(digits))} ${UNITS[unit]}`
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
        return { phase: 'cancelling', fraction: null, label: 'Cancelling: waiting for the agent to stop' }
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

/** One line on how a finished run ended: its failure reason or how many tests passed. */
export function outcomeText(run: BenchmarkRun): string {
    if (run.failure) return run.failure.message
    if (!run.report) return isRunActive(run.status) ? 'In progress' : 'No result reported'
    const ok = run.report.cases.filter((result) => result.status === 'ok').length
    return `${ok} of ${run.report.cases.length} tests completed`
}

/** The first figure of each completed test, for the history row. */
export function headlineMetrics(run: BenchmarkRun, limit = 3): string[] {
    const lines: string[] = []
    for (const result of run.report?.cases ?? []) {
        const metric = result.status === 'ok' ? result.metrics[0] : undefined
        if (metric) lines.push(`${result.case} ${metric.name} ${formatMetric(metric.value, metric.unit)}`)
    }
    return lines.slice(0, limit)
}

/** The settings of a run in one line. */
export function settingsSummary(settings: BenchmarkSettings): string {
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
 * the host and that it can be cancelled.
 * @param nodeName Display name of the host.
 * @param cases The tests that will run.
 * @param maxDurationMs The time budget.
 */
export function loadStatement(nodeName: string, cases: readonly BenchmarkCase[], maxDurationMs: number): string[] {
    return [
        `This starts a benchmark on ${nodeName} that runs for at most ${formatDuration(maxDurationMs)}.`,
        ...cases.map((name) => CASE_LOAD[name]),
        'Other workloads on the host may slow down while it runs, so the figures are not a measure of idle capacity.',
        'You can cancel it at any time. A cancelled run keeps what it measured so far in the history.',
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

/** The ids of the two newest successful runs of one test version, newest first, to start a comparison with. */
export function latestComparablePair(runs: readonly BenchmarkRun[]): string[] {
    const usable = runs.filter(canCompare)
    const newest = usable[0]
    if (!newest) return []
    const partner = usable.slice(1).find((run) => run.testVersion === newest.testVersion)
    return partner ? [newest.id, partner.id] : []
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
