import type { BenchmarkRun, MonitorSeries } from '@fullstack-starter/shared'
import type { RunContext } from './benchmark-trend'

/** The metric that tells how busy the processors of a machine were. */
export const CPU_USAGE_KEY = 'cpu.usage'

/** The metric of the thermal throttling level, reported by desktop collectors. */
export const THERMAL_THROTTLE_KEY = 'throttle.thermal'

/** The metric of an active power limit, reported by desktop collectors. */
export const POWER_LIMIT_KEY = 'throttle.power'

/** How long before a run the CPU load is read, to see what else kept the machine busy. */
export const PRE_RUN_WINDOW_MS = 120_000

/** Reads the history of metric keys between two moments, from the server or from the local collector. */
export type SeriesReader = (start: number, end: number, keys: string[], signal?: AbortSignal) => Promise<MonitorSeries>

type Points = MonitorSeries['series'][string]

function mean(values: readonly number[]): number | null {
    return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length
}

function within(points: Points | undefined, from: number, to: number): Points {
    return (points ?? []).filter((point) => {
        const at = Date.parse(point.at)
        return at >= from && at <= to
    })
}

/**
 * Condenses the history around one run into the few figures a slowdown is explained with.
 * @param series The metric history that covers the run and the minutes before it.
 * @param run The start and end of the run, as the report states them.
 * @param temperatureKeys The temperature keys of the host. The hottest reading of any of them is the peak.
 */
export function summarizeRunContext(
    series: MonitorSeries['series'],
    run: { startedAt: string; finishedAt: string },
    temperatureKeys: readonly string[],
): RunContext {
    const start = Date.parse(run.startedAt)
    const end = Date.parse(run.finishedAt)
    const during = (key: string) => within(series[key], start, end)
    const peaks = temperatureKeys.flatMap((key) => during(key).map((point) => point.max))
    const thermal = during(THERMAL_THROTTLE_KEY).map((point) => point.max)
    const power = during(POWER_LIMIT_KEY).map((point) => point.max)
    return {
        preRunCpuPercent: mean(within(series[CPU_USAGE_KEY], start - PRE_RUN_WINDOW_MS, start).map((p) => p.value)),
        peakTemperatureC: peaks.length === 0 ? null : Math.max(...peaks),
        thermalLevel: thermal.length === 0 ? null : Math.max(...thermal),
        powerLimited: power.length === 0 ? null : Math.max(...power) > 0,
    }
}

/**
 * Reads what the machine did around the given runs. A run whose history cannot be read is left out, so a
 * missing history lowers the evidence but never fails the trend.
 * @param read Reads the metric history of the node.
 * @param runs The runs to read, each with a report that states when it started and ended.
 * @param temperatureKeys The temperature keys of the host, empty when they are not known.
 * @param signal Cancels the reads when the view goes away.
 * @returns The context of every run that could be read, by run id.
 */
export async function readRunContexts(
    read: SeriesReader,
    runs: readonly BenchmarkRun[],
    temperatureKeys: readonly string[],
    signal?: AbortSignal,
): Promise<Map<string, RunContext>> {
    const keys = [CPU_USAGE_KEY, THERMAL_THROTTLE_KEY, POWER_LIMIT_KEY, ...temperatureKeys]
    const entries = await Promise.all(
        runs.map(async (run): Promise<[string, RunContext] | undefined> => {
            const report = run.report
            if (!report) return undefined
            try {
                const batch = await read(
                    Date.parse(report.startedAt) - PRE_RUN_WINDOW_MS,
                    Date.parse(report.finishedAt),
                    keys,
                    signal,
                )
                return [run.id, summarizeRunContext(batch.series, report, temperatureKeys)]
            } catch {
                return undefined
            }
        }),
    )
    return new Map(entries.filter((entry): entry is [string, RunContext] => entry !== undefined))
}
