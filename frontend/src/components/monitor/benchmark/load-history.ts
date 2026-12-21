import {
    BENCHMARK_MIN_REST_MS,
    benchmarkVerificationFailed,
    type BenchmarkRun,
    type BenchmarkSeries,
} from '@fullstack-starter/shared'
import { formatDuration } from '../operation-format'
import { outcomeText, toggleRun } from './benchmark-model'
import { isLoadRun } from './benchmark-modes'
import { formatPercent, loadFailureLabel, sourceLabel, stopReasonLabel } from './stress-report-model'

/** The most stress runs one overlay draws, so the lines stay readable. */
export const OVERLAY_MAX_RUNS = 4

/** A signal of a stress run that can be laid over the same signal of another run. */
export type OverlayMetric = { kind: 'throughput' | 'temperature'; key: string }

/** An entry of the picker of the overlay. */
export type OverlayOption = { id: string; label: string; metric: OverlayMetric }

/** One run of the overlay with the name its line carries. */
export type OverlayRun = { id: string; label: string; series: BenchmarkSeries }

/** One second of the overlay: the value of every run at that second, `null` where a run has none. */
export type OverlayRow = { second: number; values: Record<string, number | null> }

/** The overlay of a set of stress runs on one chart. */
export type OverlayChart = { rows: OverlayRow[]; unit: string; runIds: string[] }

const RESTING_MESSAGE = /\brest(?:s|ing)?\b/i
const MINUTES_IN_MESSAGE = /(\d+)\s*min/i

function measuredLoadRuns(runs: readonly BenchmarkRun[]): BenchmarkRun[] {
    return runs.filter((run) => isLoadRun(run) && run.report !== null && run.finishedAt !== null)
}

/**
 * How much longer the machine has to rest before the next stress or stability run is accepted, computed from the
 * newest load run of the history that measured. The server and the agent apply the same rest and refuse an earlier
 * start, so this only tells the user before they try.
 * @param runs The history of the node.
 * @param nowMs The current time.
 * @returns Milliseconds to wait, 0 when the machine has rested.
 */
export function restRemainingMs(runs: readonly BenchmarkRun[], nowMs: number): number {
    const finished = measuredLoadRuns(runs).map((run) => Date.parse(run.finishedAt!))
    if (finished.length === 0) return 0
    return Math.max(0, Math.max(...finished) + BENCHMARK_MIN_REST_MS - nowMs)
}

/**
 * The notice that the machine is resting, with the time that is left.
 * @param remainingMs Milliseconds to wait.
 */
export function restingText(remainingMs: number): string {
    return `The machine is resting after its last stress or stability run. The next one can start in ${formatDuration(Math.ceil(remainingMs / 1000) * 1000)}.`
}

/**
 * Whether a refusal says that the machine has not rested long enough. The server answers with the code
 * `BENCHMARK_RESTING`, the agent with `benchmarkResting`, and the desktop shell passes the agent message on.
 * @param code The error code of the refusal, if it has one.
 * @param message The message of the refusal.
 */
export function isRestingRefusal(code: string | undefined, message: string): boolean {
    return code === 'BENCHMARK_RESTING' || code === 'benchmarkResting' || RESTING_MESSAGE.test(message)
}

/**
 * The wait a refusal names, for example `Try again in 7 min`.
 * @param message The message of the refusal.
 * @returns Milliseconds, or `null` when the message names none.
 */
export function restWaitInMessageMs(message: string): number | null {
    const minutes = MINUTES_IN_MESSAGE.exec(message)
    return minutes ? Number(minutes[1]) * 60_000 : null
}

/**
 * The notice to show when the machine rests, from the history and from a refusal of a start if there was one. The
 * longer wait wins, so a rounded-up figure of the server never hides the exact one.
 * @param runs The history of the node.
 * @param nowMs The current time.
 * @param refusal The last refusal of a start with its code, or `undefined`.
 * @returns The notice, or `null` when the machine is not resting.
 */
export function restingNotice(
    runs: readonly BenchmarkRun[],
    nowMs: number,
    refusal?: { code: string | undefined; message: string },
): string | null {
    const fromHistory = restRemainingMs(runs, nowMs)
    const refused = refusal !== undefined && isRestingRefusal(refusal.code, refusal.message)
    const fromRefusal = refused ? (restWaitInMessageMs(refusal.message) ?? 0) : 0
    const remaining = Math.max(fromHistory, fromRefusal)
    if (remaining > 0) return restingText(remaining)
    return refused ? 'The machine is resting after its last stress or stability run. Try again in a few minutes.' : null
}

/**
 * How a finished load run ended, in one sentence: the reason it was stopped, the wrong results it found, the verdict
 * of its report or, for a run without a report, the reason of its failure.
 * @param run The run.
 */
export function loadOutcomeText(run: BenchmarkRun): string {
    const part = run.report?.stress ?? run.report?.stability
    if (part) {
        if (benchmarkVerificationFailed(run.report!)) {
            const stop = part.stopReason ? ` ${stopReasonLabel(part.stopReason)}` : ''
            return `The machine computed or stored a result wrongly.${stop}`
        }
        if (part.stopReason && part.stopReason !== 'cancelled') return stopReasonLabel(part.stopReason)
        return part.stopReason ? `${stopReasonLabel(part.stopReason)} ${part.verdict}` : part.verdict
    }
    const label = run.failure ? loadFailureLabel(run.failure.code) : undefined
    return label ?? outcomeText(run)
}

/**
 * The first figures of a load run for its history row: how much of its burst each workload sustained, or how many
 * wrong results the verification found.
 * @param run The run.
 */
export function loadHeadlines(run: BenchmarkRun): string[] {
    const report = run.report
    if (report?.stress) {
        return report.stress.figures.workloads.map(
            (workload) =>
                `${sourceLabel(workload.case)} sustained ${formatPercent(workload.sustainedRatioPercent)} of burst`,
        )
    }
    if (report?.stability) {
        const { totalMismatches } = report.stability.verification
        return [
            totalMismatches === 0
                ? 'No wrong result'
                : `${totalMismatches} wrong ${totalMismatches === 1 ? 'result' : 'results'}`,
        ]
    }
    return []
}

/**
 * Whether a run has a per-second series that can be overlaid.
 * @param run The run.
 */
export function canOverlay(run: BenchmarkRun): boolean {
    return run.status === 'succeeded' && (run.report?.stress?.series.points ?? 0) > 0
}

/**
 * Why a run cannot be ticked for the overlay, or `undefined` when it can.
 * @param run The run.
 */
export function overlayBlockedReason(run: BenchmarkRun): string | undefined {
    if (canOverlay(run)) return undefined
    return run.status === 'succeeded'
        ? 'This run carries no per-second series'
        : 'Only finished stress runs can be overlaid'
}

/**
 * The ids of the two newest stress runs that share a test version, to start the overlay with. A newer run
 * without a partner is skipped, so the default is always a pair that may be compared.
 * @param stressRuns The stress runs of the history, newest first.
 */
export function latestOverlayPair(stressRuns: readonly BenchmarkRun[]): string[] {
    const usable = stressRuns.filter(canOverlay)
    for (const [index, run] of usable.entries()) {
        const partner = usable.slice(index + 1).find((other) => other.testVersion === run.testVersion)
        if (partner) return [run.id, partner.id]
    }
    return []
}

/**
 * Adds or removes a run from the overlay selection, never beyond the number of lines one chart draws.
 * @param selected The ticked runs.
 * @param runId The run that was clicked.
 */
export function toggleOverlayRun(selected: readonly string[], runId: string): string[] {
    return toggleRun(selected, runId, OVERLAY_MAX_RUNS)
}

/**
 * The name of the line of a run in the overlay: when it started and its duration.
 * @param run The run.
 */
export function overlayRunLabel(run: BenchmarkRun): string {
    const when = new Date(run.startedAt ?? run.createdAt).toLocaleString()
    const load = run.report?.stress?.loadSeconds
    return load === undefined ? when : `${when} · ${formatDuration(load * 1000)}`
}

/**
 * The selected stress runs that can be overlaid, in the order of the selection.
 * @param runs The stress runs of the history.
 * @param selected The ticked run ids.
 */
export function overlayRuns(runs: readonly BenchmarkRun[], selected: readonly string[]): OverlayRun[] {
    return selected.flatMap((id) => {
        const run = runs.find((entry) => entry.id === id)
        const series = run && canOverlay(run) ? run.report?.stress?.series : undefined
        return run && series ? [{ id, label: overlayRunLabel(run), series }] : []
    })
}

/**
 * Why the selected runs cannot be drawn over each other, or `null` when they can: fewer than two runs, or runs of
 * different test versions, which are never compared.
 * @param runs The selected runs.
 */
export function overlayBlockedMessage(runs: readonly BenchmarkRun[]): string | null {
    if (runs.filter(canOverlay).length < 2) return 'Tick at least two finished stress runs to lay them over each other.'
    const versions = [...new Set(runs.map((run) => run.testVersion))].sort()
    return versions.length > 1
        ? `These runs used different test versions (${versions.join(', ')}), so they cannot be overlaid.`
        : null
}

/**
 * The signals the picker of the overlay offers: the throughput of every workload and the temperature of every
 * sensor group that at least one of the runs measured.
 * @param runs The runs of the overlay.
 */
export function overlayOptions(runs: readonly OverlayRun[]): OverlayOption[] {
    const options = new Map<string, OverlayOption>()
    for (const run of runs) {
        for (const entry of run.series.throughput) {
            const id = `throughput:${entry.case}`
            if (!options.has(id)) {
                options.set(id, {
                    id,
                    label: `${sourceLabel(entry.case)} throughput`,
                    metric: { kind: 'throughput', key: entry.case },
                })
            }
        }
        for (const entry of run.series.temperatureCelsius) {
            const id = `temperature:${entry.group}`
            if (!options.has(id) && entry.values.some((value) => value !== null)) {
                options.set(id, {
                    id,
                    label: `${sourceLabel(entry.group)} temperature`,
                    metric: { kind: 'temperature', key: entry.group },
                })
            }
        }
    }
    return [...options.values()]
}

function valuesOf(
    series: BenchmarkSeries,
    metric: OverlayMetric,
): { values: readonly (number | null)[]; unit: string } | undefined {
    if (metric.kind === 'throughput') {
        const found = series.throughput.find((entry) => entry.case === metric.key)
        return found ? { values: found.values, unit: found.unit } : undefined
    }
    const found = series.temperatureCelsius.find((entry) => entry.group === metric.key)
    return found ? { values: found.values, unit: '°C' } : undefined
}

/**
 * Lines the same signal of several stress runs up on one time axis, in seconds since the load started. Runs whose
 * series use a different interval keep their own seconds and the others read `null` there. A run without the
 * signal is left out.
 * @param runs The runs of the overlay.
 * @param metric The signal to draw.
 */
export function overlayChart(runs: readonly OverlayRun[], metric: OverlayMetric): OverlayChart {
    const bySecond = new Map<number, Record<string, number | null>>()
    const drawn: string[] = []
    let unit = ''
    for (const run of runs) {
        const found = valuesOf(run.series, metric)
        if (!found) continue
        drawn.push(run.id)
        unit = unit || found.unit
        for (let index = 0; index < run.series.points; index += 1) {
            const second = (index + 1) * run.series.intervalSeconds
            const row = bySecond.get(second) ?? {}
            row[run.id] = found.values[index] ?? null
            bySecond.set(second, row)
        }
    }
    const rows = [...bySecond.entries()]
        .sort(([left], [right]) => left - right)
        .map(([second, values]) => ({
            second,
            values: Object.fromEntries(drawn.map((id) => [id, values[id] ?? null])),
        }))
    return { rows, unit, runIds: drawn }
}
