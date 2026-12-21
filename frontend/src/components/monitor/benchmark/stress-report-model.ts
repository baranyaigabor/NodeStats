import {
    BENCHMARK_STOP_FAILURE_CODES,
    type BenchmarkSeries,
    type BenchmarkStopReason,
    type BenchmarkStressFigures,
    type BenchmarkStressReport,
} from '@fullstack-starter/shared'
import { formatDuration } from '../operation-format'
import { formatMetric } from './benchmark-model'

/** One value of a row of the figures table, with the workload or sensor group it belongs to when the row has several. */
export type FigureValue = { label: string | null; text: string }

/** One row of the figures table. */
export type FigureRow = { key: string; title: string; values: FigureValue[] }

/** One second of a stress run on the time axis of the chart. */
export type StressChartRow = {
    second: number
    coolDown: boolean
    throughput: Record<string, number | null>
    percentOfBurst: Record<string, number | null>
    temperature: Record<string, number | null>
    fanRpm: number | null
    thermalLevel: number | null
}

/** What the chart needs of the figures to give throughput as a share of the burst: the burst of every workload. */
export type BurstSource = { readonly workloads: readonly { readonly case: string; readonly burst: number }[] }

/** A moment of the run the chart marks with a vertical line. */
export type ChartMarker = { second: number; label: string }

type Workload = BenchmarkStressFigures['workloads'][number]
type Thermal = NonNullable<BenchmarkStressFigures['thermalStateReached']>

const SOURCE_LABELS: Record<string, string> = { cpu: 'CPU', gpu: 'GPU', soc: 'SoC', memory: 'Memory', disk: 'Disk' }

const MACOS_THERMAL_STATES = ['nominal', 'fair', 'serious', 'critical'] as const
const LINUX_THROTTLE_STATES = ['no throttling', 'throttle counters rose'] as const
const WINDOWS_SPEED_LIMITS = [
    'no speed limit',
    'speed limited below 100%',
    'speed limited below 70%',
    'speed limited below 40%',
] as const

const STOP_LABELS: Record<BenchmarkStopReason, string> = {
    cancelled: 'You stopped the run.',
    timeBudget: 'The run used up its time budget.',
    temperature:
        'Stopped automatically: a processor or SoC sensor reached the temperature limit (95 °C, or 5 °C under the critical value of the sensor).',
    thermalCritical: 'Stopped automatically: macOS reported the critical thermal state.',
    speedLimit: 'Stopped automatically: Windows held the processor under 40% of its speed for 30 seconds.',
    onBattery: 'Stopped automatically: the machine switched to battery power.',
    lowMemory: 'Stopped automatically: available memory fell under the 512 MiB reserve.',
    lowDisk: 'Stopped automatically: free disk space fell under the 1 GiB reserve.',
    channelLost: 'Stopped automatically: the agent lost its control channel to the server.',
}

const EXTRA_FAILURE_LABELS: Record<string, string> = {
    benchmarkResting: 'Not started: the machine had not rested long enough since its last stress or stability run.',
    benchmarkVerificationFailed: 'The machine computed or stored a result wrongly.',
}

const SAFETY_STOPS: readonly BenchmarkStopReason[] = [
    'temperature',
    'thermalCritical',
    'speedLimit',
    'onBattery',
    'lowMemory',
    'lowDisk',
    'channelLost',
]

/**
 * The name of a workload, sensor group or test as the report shows it.
 * @param key The key as the report spells it, for example `cpu` or `soc`.
 */
export function sourceLabel(key: string): string {
    return SOURCE_LABELS[key] ?? key
}

/**
 * Why a run ended before its planned load phase, in words.
 * @param reason The stop reason of the report.
 */
export function stopReasonLabel(reason: BenchmarkStopReason): string {
    return STOP_LABELS[reason]
}

/**
 * Whether the agent stopped the run on its own for a safety rule, as opposed to a request or a time limit.
 * @param reason The stop reason of the report.
 */
export function isSafetyStop(reason: BenchmarkStopReason): boolean {
    return SAFETY_STOPS.includes(reason)
}

/**
 * The words for a failure code of a load run, for the stop failure codes and the two codes only load runs have. A
 * code that has no label of its own returns `undefined`, and the caller keeps the message of the server.
 * @param code The failure code of the run.
 */
export function loadFailureLabel(code: string): string | undefined {
    const extra = EXTRA_FAILURE_LABELS[code]
    if (extra) return extra
    const reason = (Object.keys(BENCHMARK_STOP_FAILURE_CODES) as BenchmarkStopReason[]).find(
        (key) => BENCHMARK_STOP_FAILURE_CODES[key] === code,
    )
    return reason ? STOP_LABELS[reason] : undefined
}

/**
 * Names the highest thermal state or speed limit a run reached, in the terms of its platform.
 * @param thermal The thermal state of the report.
 */
export function thermalStateLabel(thermal: Thermal): string {
    switch (thermal.source) {
        case 'macosThermalState':
            return `${MACOS_THERMAL_STATES[thermal.level] ?? 'critical'} thermal state`
        case 'linuxThrottleCounter':
            return LINUX_THROTTLE_STATES[Math.min(thermal.level, LINUX_THROTTLE_STATES.length - 1)]!
        case 'windowsSpeedLimit':
            return WINDOWS_SPEED_LIMITS[thermal.level] ?? WINDOWS_SPEED_LIMITS[WINDOWS_SPEED_LIMITS.length - 1]!
        default: {
            const unreachable: never = thermal.source
            return unreachable
        }
    }
}

/**
 * Formats a temperature with one decimal.
 * @param celsius The temperature.
 */
export function formatCelsius(celsius: number): string {
    return `${Number(celsius.toFixed(1))} °C`
}

/**
 * Formats a share in percent with at most one decimal.
 * @param percent The share.
 */
export function formatPercent(percent: number): string {
    return `${Number(percent.toFixed(1))}%`
}

/**
 * Formats a fan speed.
 * @param rpm Revolutions per minute.
 */
export function formatRpm(rpm: number): string {
    return `${rpm.toLocaleString('en-US')} rpm`
}

/**
 * Formats the time to throttle of a workload: the moment the rolling median fell under 90% of burst, or the
 * statement that it never did.
 * @param seconds Seconds into the load phase, `undefined` when the workload did not throttle.
 */
export function throttleText(seconds: number | undefined): string {
    return seconds === undefined ? 'Did not throttle' : `After ${formatDuration(seconds * 1000)}`
}

function perWorkload(workloads: readonly Workload[], text: (workload: Workload) => string): FigureValue[] {
    return workloads.map((workload) => ({ label: sourceLabel(workload.case), text: text(workload) }))
}

function fanText(fan: NonNullable<BenchmarkStressFigures['fan']>): string {
    return `idle ${formatRpm(fan.idleRpm)}, peak ${formatRpm(fan.peakRpm)}, steady ${formatRpm(fan.steadyRpm)}`
}

function recoveryText(recovery: NonNullable<BenchmarkStressFigures['recovery']>): string {
    const time = formatDuration(recovery.seconds * 1000)
    return recovery.recovered ? time : `Not within 5 °C of the starting temperature after ${time}`
}

function interferenceText(interference: NonNullable<BenchmarkStressFigures['interference']>): string {
    const base = `Other processes were above 10% CPU for ${formatPercent(interference.sharePercent)} of the run, ${formatPercent(interference.averagePercent)} on average`
    return interference.warning ? `${base}. They may distort the result.` : base
}

/**
 * The rows of the figures table, in the order of the plan: burst, sustained, ratio, time to throttle, temperatures,
 * thermal state, fan response, recovery, interference and the verdict. A figure the agent could not read has no
 * row, so nothing is shown as measured that was not.
 * @param report The stress part of a report.
 */
export function figureRows(report: BenchmarkStressReport): FigureRow[] {
    const { figures } = report
    const rows: FigureRow[] = []
    if (figures.workloads.length > 0) {
        rows.push(
            {
                key: 'burst',
                title: 'Burst throughput',
                values: perWorkload(figures.workloads, (item) => formatMetric(item.burst, item.unit)),
            },
            {
                key: 'sustained',
                title: 'Sustained throughput',
                values: perWorkload(figures.workloads, (item) => formatMetric(item.sustained, item.unit)),
            },
            {
                key: 'ratio',
                title: 'Sustained ratio',
                values: perWorkload(figures.workloads, (item) => formatPercent(item.sustainedRatioPercent)),
            },
            {
                key: 'throttle',
                title: 'Time to throttle',
                values: perWorkload(figures.workloads, (item) => throttleText(item.timeToThrottleSeconds)),
            },
        )
    }
    if (figures.temperatures.length > 0) {
        rows.push({
            key: 'temperature',
            title: 'Peak and steady temperature',
            values: figures.temperatures.map((entry) => ({
                label: sourceLabel(entry.group),
                text: `peak ${formatCelsius(entry.peakCelsius)}, steady ${formatCelsius(entry.steadyCelsius)}`,
            })),
        })
    }
    if (figures.thermalStateReached) {
        rows.push({
            key: 'thermal',
            title: 'Thermal state reached',
            values: [{ label: null, text: thermalStateLabel(figures.thermalStateReached) }],
        })
    }
    if (figures.fan) {
        rows.push({ key: 'fan', title: 'Fan response', values: [{ label: null, text: fanText(figures.fan) }] })
    }
    if (figures.recovery) {
        rows.push({
            key: 'recovery',
            title: 'Recovery time',
            values: [{ label: null, text: recoveryText(figures.recovery) }],
        })
    }
    if (figures.interference) {
        rows.push({
            key: 'interference',
            title: 'Interference',
            values: [{ label: null, text: interferenceText(figures.interference) }],
        })
    }
    rows.push({ key: 'verdict', title: 'Verdict', values: [{ label: null, text: report.verdict }] })
    return rows
}

function valueAt(values: readonly (number | null)[], index: number): number | null {
    return values[index] ?? null
}

/**
 * Lays the per-second series of a report out as rows of one chart. Point `i` ends `offsetSeconds + (i + 1) *
 * intervalSeconds` after the load started. Throughput is also given as a share of the burst of its workload, so
 * workloads with different units share one axis. A signal the machine could not read stays `null`.
 * @param series The series of the report, or the window of a running test.
 * @param figures The figures that carry the burst of every workload.
 * @param offsetSeconds The seconds between the load start and the first point, `0` for a whole report.
 */
export function seriesToChartRows(series: BenchmarkSeries, figures: BurstSource, offsetSeconds = 0): StressChartRow[] {
    const bursts = new Map(figures.workloads.map((workload) => [workload.case, workload.burst]))
    return Array.from({ length: series.points }, (_, index) => {
        const throughput: Record<string, number | null> = {}
        const percentOfBurst: Record<string, number | null> = {}
        for (const entry of series.throughput) {
            const value = valueAt(entry.values, index)
            const burst = bursts.get(entry.case)
            throughput[entry.case] = value
            percentOfBurst[entry.case] = value === null || !burst ? null : (value / burst) * 100
        }
        const temperature: Record<string, number | null> = {}
        for (const entry of series.temperatureCelsius) temperature[entry.group] = valueAt(entry.values, index)
        return {
            second: offsetSeconds + (index + 1) * series.intervalSeconds,
            coolDown: index >= series.loadPoints,
            throughput,
            percentOfBurst,
            temperature,
            fanRpm: valueAt(series.fanRpm, index),
            thermalLevel: valueAt(series.thermalLevel, index),
        }
    })
}

/**
 * The moments the chart marks: the first throttle of every workload that throttled and the start of the cool-down.
 * @param report The stress part of a report.
 */
export function chartMarkers(report: BenchmarkStressReport): ChartMarker[] {
    const markers: ChartMarker[] = []
    for (const workload of report.figures.workloads) {
        if (workload.timeToThrottleSeconds !== undefined) {
            markers.push({
                second: workload.timeToThrottleSeconds,
                label: `${sourceLabel(workload.case)} throttles`,
            })
        }
    }
    const { series } = report
    if (series.loadPoints > 0 && series.loadPoints < series.points) {
        markers.push({ second: series.loadPoints * series.intervalSeconds, label: 'Cool-down' })
    }
    return markers.sort((left, right) => left.second - right.second)
}

/**
 * The burst of every workload as the text of the legend.
 * @param workloads The workloads with their burst.
 */
export function burstTexts(
    workloads: readonly { case: string; unit: string; burst: number }[],
): { case: string; text: string }[] {
    return workloads.map((workload) => ({
        case: workload.case,
        text: `${sourceLabel(workload.case)} burst ${formatMetric(workload.burst, workload.unit)}`,
    }))
}

/**
 * The burst of every workload of a report, as the text of the legend.
 * @param report The stress part of a report.
 */
export function burstReferences(report: BenchmarkStressReport): { case: string; text: string }[] {
    return burstTexts(report.figures.workloads)
}

/** Whether the series of a report has a fan reading in at least one second. */
export function hasFanSeries(series: BenchmarkSeries): boolean {
    return series.fanRpm.some((value) => value !== null)
}

/** Whether the series of a report has a temperature reading in at least one second. */
export function hasTemperatureSeries(series: BenchmarkSeries): boolean {
    return series.temperatureCelsius.some((entry) => entry.values.some((value) => value !== null))
}
