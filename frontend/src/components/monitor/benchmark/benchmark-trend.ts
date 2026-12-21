import { metricDirection, type BenchmarkMetricDirection, type BenchmarkRun } from '@fullstack-starter/shared'

/** A result that is this many percent worse than the median of the earlier runs is a slowdown. */
export const SLOWDOWN_THRESHOLD_PERCENT = 10

/** Number of the first runs of a test version that measure the normal run-to-run noise of a host. */
export const NOISE_BASELINE_RUNS = 5

/** Earlier runs of the same test version a verdict needs, so one odd run is never the whole baseline. */
export const MIN_EARLIER_RUNS = 3

const TEMPERATURE_RISE_C = 5
const BACKGROUND_LOAD_RISE_PERCENT = 15

/** One measured value of one run. */
export type TrendPoint = { runId: string; at: string; value: number }

/** The range of values the first runs of a metric covered. */
export type NoiseBand = { low: number; high: number; runs: number }

/** The development of one metric over the runs of the compared test version. */
export type MetricTrend = {
    key: string
    title: string
    unit: string
    direction: BenchmarkMetricDirection
    points: TrendPoint[]
    noise: NoiseBand | null
    latest: number
    median: number | null
    degradationPercent: number | null
    slowdown: boolean
}

/** One metric that fell behind its median. */
export type SlowMetric = {
    key: string
    title: string
    unit: string
    latest: number
    median: number
    degradationPercent: number
}

/** The slowdown verdict: what fell behind and by how much. */
export type SlowdownVerdict = {
    metrics: SlowMetric[]
    worst: SlowMetric
    earlierRuns: number
    summary: string
}

/** Where a trend stands. */
export type TrendState = 'empty' | 'building' | 'steady' | 'slowdown'

/** The trend of the standard benchmark of one node. */
export type TrendAnalysis = {
    state: TrendState
    testVersion: string | null
    runs: number
    latestRunId: string | null
    metrics: MetricTrend[]
    slowdown: SlowdownVerdict | null
    notes: string[]
}

/** What the machine did around one run, read from the metric history of the node. */
export type RunContext = {
    preRunCpuPercent: number | null
    peakTemperatureC: number | null
    thermalLevel: number | null
    powerLimited: boolean | null
}

/** A likely reason for a slowdown. `measured` causes rest on the metric history, `pattern` causes on which tests slowed down. */
export type SlowdownCause = { id: string; text: string; evidence: 'measured' | 'pattern' }

type Report = NonNullable<BenchmarkRun['report']>

type Candidate = { run: BenchmarkRun; report: Report; at: number }

function finishedAtOf(run: BenchmarkRun): number {
    return Date.parse(run.finishedAt ?? run.startedAt ?? run.createdAt)
}

function hasResult(run: BenchmarkRun): run is BenchmarkRun & { report: Report } {
    return run.status === 'succeeded' && run.report !== null
}

/**
 * The median of a list of numbers.
 * @param values The numbers, in any order.
 * @returns The middle value, the mean of the two middle values for an even count, or `null` for an empty list.
 */
export function median(values: readonly number[]): number | null {
    if (values.length === 0) return null
    const sorted = [...values].sort((left, right) => left - right)
    const middle = Math.floor(sorted.length / 2)
    return sorted.length % 2 === 1 ? (sorted[middle] ?? null) : (sorted[middle - 1]! + sorted[middle]!) / 2
}

/**
 * How much worse a value is than a reference, in percent of the reference. A faster result is negative. Metrics
 * without a known better direction have no degradation.
 * @param direction Which way is better.
 * @param latest The value to judge.
 * @param reference The value to judge it against.
 */
export function degradationPercent(
    direction: BenchmarkMetricDirection,
    latest: number,
    reference: number,
): number | null {
    if (reference === 0 || direction === 'neutral') return null
    const change = direction === 'higherIsBetter' ? reference - latest : latest - reference
    return (change / Math.abs(reference)) * 100
}

function noiseOf(values: readonly number[]): NoiseBand | null {
    const first = values.slice(0, NOISE_BASELINE_RUNS)
    if (first.length < 2) return null
    return { low: Math.min(...first), high: Math.max(...first), runs: first.length }
}

function metricTrends(group: readonly Candidate[]): MetricTrend[] {
    const latest = group[group.length - 1]!
    const trends: MetricTrend[] = []
    for (const result of latest.report.cases) {
        if (result.status !== 'ok') continue
        for (const metric of result.metrics ?? []) {
            const key = `${result.case}:${metric.name}:${metric.unit}`
            const points: TrendPoint[] = []
            for (const { run, report, at } of group) {
                const found = report.cases
                    .find((entry) => entry.case === result.case && entry.status === 'ok')
                    ?.metrics?.find((entry) => entry.name === metric.name && entry.unit === metric.unit)
                if (found) points.push({ runId: run.id, at: new Date(at).toISOString(), value: found.value })
            }
            const earlier = points.slice(0, -1).map(({ value }) => value)
            const direction = metricDirection(metric.unit)
            const reference = earlier.length >= MIN_EARLIER_RUNS ? median(earlier) : null
            const degradation = reference === null ? null : degradationPercent(direction, metric.value, reference)
            trends.push({
                key,
                title: `${result.case} · ${metric.name}`,
                unit: metric.unit,
                direction,
                points,
                noise: noiseOf(points.map(({ value }) => value)),
                latest: metric.value,
                median: reference,
                degradationPercent: degradation,
                slowdown: degradation !== null && degradation > SLOWDOWN_THRESHOLD_PERCENT,
            })
        }
    }
    return trends
}

function slowdownOf(metrics: readonly MetricTrend[], earlierRuns: number): SlowdownVerdict | null {
    const slow: SlowMetric[] = metrics.flatMap((metric) =>
        metric.slowdown && metric.median !== null && metric.degradationPercent !== null
            ? [
                  {
                      key: metric.key,
                      title: metric.title,
                      unit: metric.unit,
                      latest: metric.latest,
                      median: metric.median,
                      degradationPercent: metric.degradationPercent,
                  },
              ]
            : [],
    )
    const worst = slow.reduce<SlowMetric | undefined>(
        (current, entry) => (current && current.degradationPercent >= entry.degradationPercent ? current : entry),
        undefined,
    )
    if (!worst) return null
    const noun = slow.length === 1 ? 'figure is' : 'figures are'
    return {
        metrics: slow,
        worst,
        earlierRuns,
        summary: `${slow.length} ${noun} more than ${SLOWDOWN_THRESHOLD_PERCENT}% below the median of ${earlierRuns} earlier runs, ${worst.title} by ${Math.round(worst.degradationPercent)}%.`,
    }
}

function settingsKey(report: Report): string {
    return JSON.stringify(report.settings)
}

function notesOf(
    runs: number,
    ignored: number,
    group: readonly Candidate[],
    metrics: readonly MetricTrend[],
): string[] {
    const notes: string[] = []
    if (ignored > 0) {
        notes.push(
            `${ignored} ${ignored === 1 ? 'run' : 'runs'} of another test version ${ignored === 1 ? 'is' : 'are'} not part of this trend.`,
        )
    }
    if (new Set(group.map(({ report }) => settingsKey(report))).size > 1) {
        notes.push('The runs used different settings, which can move the figures on its own.')
    }
    const width = Math.max(
        0,
        ...metrics.flatMap(({ noise, median: reference }) =>
            noise && reference ? [((noise.high - noise.low) / Math.abs(reference)) * 100] : [],
        ),
    )
    if (width > SLOWDOWN_THRESHOLD_PERCENT) {
        notes.push(
            `The first runs differ by up to ${Math.round(width)}% on their own, so a verdict on this host is less certain than the ${SLOWDOWN_THRESHOLD_PERCENT}% threshold suggests.`,
        )
    }
    if (runs > 0 && runs <= MIN_EARLIER_RUNS) {
        notes.push(`A verdict needs at least ${MIN_EARLIER_RUNS + 1} runs of the same test version.`)
    }
    return notes
}

/**
 * Builds the trend of the standard benchmark of one node from its history. Only successful runs with a report
 * count, and only those of the test version of the newest run, because figures of different versions are never
 * comparable. For every metric the first five runs give the band of normal run-to-run noise, and the newest run
 * is a slowdown when it is more than 10% worse than the median of the earlier runs, given at least three of them.
 * @param runs The history of the node, in any order.
 */
export function analyzeTrend(runs: readonly BenchmarkRun[]): TrendAnalysis {
    const candidates: Candidate[] = runs
        .filter(hasResult)
        .map((run) => ({ run, report: run.report, at: finishedAtOf(run) }))
        .sort((left, right) => left.at - right.at)
    const latest = candidates[candidates.length - 1]
    if (!latest) {
        return { state: 'empty', testVersion: null, runs: 0, latestRunId: null, metrics: [], slowdown: null, notes: [] }
    }
    const group = candidates.filter(({ report }) => report.testVersion === latest.report.testVersion)
    const metrics = metricTrends(group)
    const slowdown = slowdownOf(metrics, group.length - 1)
    const state: TrendState = slowdown !== null ? 'slowdown' : group.length > MIN_EARLIER_RUNS ? 'steady' : 'building'
    return {
        state,
        testVersion: latest.report.testVersion,
        runs: group.length,
        latestRunId: latest.run.id,
        metrics,
        slowdown,
        notes: notesOf(group.length, candidates.length - group.length, group, metrics),
    }
}

function patternCauses(verdict: SlowdownVerdict, measuredCases: readonly string[]): SlowdownCause[] {
    const slowCases = [...new Set(verdict.metrics.map(({ key }) => key.split(':')[0] ?? ''))]
    const all = measuredCases.length > 1 && measuredCases.every((name) => slowCases.includes(name))
    const text = (() => {
        if (all) {
            return 'Every test slowed down together, which points at the whole machine: a changed power profile, thermal throttling or heavy background load.'
        }
        if (slowCases.length === 1 && slowCases[0] === 'cpu') {
            return 'Only the processor test slowed down: thermal throttling, a lower power limit or a busy background process fit best.'
        }
        if (slowCases.length === 1 && slowCases[0] === 'memory') {
            return 'Only the memory test slowed down: memory pressure, another process using bandwidth or a changed memory setup.'
        }
        if (slowCases.length === 1 && slowCases[0] === 'disk') {
            return 'Only the disk test slowed down: a fuller or more worn drive, background disk activity or a different I/O mode.'
        }
        return `The ${slowCases.join(' and ')} tests slowed down while the others did not, which points at what those tests share rather than the whole machine.`
    })()
    return [{ id: 'pattern', text, evidence: 'pattern' }]
}

function ioModeCause(latest: Report | undefined, earlier: readonly Report[]): SlowdownCause[] {
    const direct = (report: Report) => report.cases.find((entry) => entry.case === 'disk')?.ioMode?.directIo
    const now = latest ? direct(latest) : undefined
    const before = earlier.map(direct).filter((value): value is boolean => value !== undefined)
    if (now === undefined || before.length === 0 || before.every((value) => value === now)) return []
    return [
        {
            id: 'io-mode',
            text: 'The disk test reached the device differently than in earlier runs (direct I/O against the page cache), so its figures are not like for like.',
            evidence: 'measured',
        },
    ]
}

function settingsCause(latest: Report | undefined, earlier: readonly Report[]): SlowdownCause[] {
    if (!latest || earlier.every((report) => settingsKey(report) === settingsKey(latest))) return []
    return [
        {
            id: 'settings',
            text: 'The newest run used different settings than earlier runs, which can move the figures on its own.',
            evidence: 'measured',
        },
    ]
}

function contextCauses(latest: RunContext, earlier: readonly RunContext[]): SlowdownCause[] {
    const reference = (pick: (context: RunContext) => number | null) =>
        median(earlier.flatMap((context) => pick(context) ?? []))
    const causes: SlowdownCause[] = []
    const peak = reference((context) => context.peakTemperatureC)
    if (latest.peakTemperatureC !== null && peak !== null && latest.peakTemperatureC - peak >= TEMPERATURE_RISE_C) {
        causes.push({
            id: 'temperature',
            text: `Temperatures were higher at the same load: the peak was ${Math.round(latest.peakTemperatureC)} °C, against ${Math.round(peak)} °C in earlier runs.`,
            evidence: 'measured',
        })
    }
    const thermal = reference((context) => context.thermalLevel) ?? 0
    if (latest.thermalLevel !== null && latest.thermalLevel > 0 && thermal === 0) {
        causes.push({
            id: 'throttling',
            text: 'The system reported thermal throttling during the run, which it did not in earlier runs.',
            evidence: 'measured',
        })
    }
    const before = reference((context) => context.preRunCpuPercent)
    if (
        latest.preRunCpuPercent !== null &&
        before !== null &&
        latest.preRunCpuPercent - before >= BACKGROUND_LOAD_RISE_PERCENT
    ) {
        causes.push({
            id: 'background',
            text: `The machine was busier before the run (${Math.round(latest.preRunCpuPercent)}% CPU, against ${Math.round(before)}% before earlier runs), so a background process may have competed with it.`,
            evidence: 'measured',
        })
    }
    const limited = earlier.filter((context) => context.powerLimited === true).length
    if (latest.powerLimited === true && limited <= earlier.length / 2) {
        causes.push({
            id: 'power-profile',
            text: 'A power limit was active during the run (a low-power profile or a frequency cap), which it mostly was not before.',
            evidence: 'measured',
        })
    }
    return causes
}

/**
 * The likely reasons for a slowdown, the measured ones first. Which tests slowed down says something about the
 * cause even without more data. When the metric history around the runs is available, higher temperatures at the
 * same load, throttling, a background process and a changed power profile are checked against the earlier runs.
 * @param runs The history of the node, in any order.
 * @param analysis The trend built from it.
 * @param contexts What the machine did around each run, by run id. Runs without an entry are not judged.
 */
export function likelyCauses(
    runs: readonly BenchmarkRun[],
    analysis: TrendAnalysis,
    contexts: ReadonlyMap<string, RunContext> = new Map(),
): SlowdownCause[] {
    if (analysis.slowdown === null || analysis.latestRunId === null) return []
    const group = runs
        .filter(hasResult)
        .filter((run) => run.report.testVersion === analysis.testVersion)
        .sort((left, right) => finishedAtOf(left) - finishedAtOf(right))
    const latest = group.find((run) => run.id === analysis.latestRunId)
    const earlier = group.filter((run) => run.id !== analysis.latestRunId)
    const latestContext = contexts.get(analysis.latestRunId)
    const earlierContexts = earlier.flatMap((run) => contexts.get(run.id) ?? [])
    const measuredCases = [...new Set(analysis.metrics.map(({ key }) => key.split(':')[0] ?? ''))]
    return [
        ...(latestContext ? contextCauses(latestContext, earlierContexts) : []),
        ...settingsCause(
            latest?.report ?? undefined,
            earlier.flatMap((run) => run.report ?? []),
        ),
        ...ioModeCause(
            latest?.report ?? undefined,
            earlier.flatMap((run) => run.report ?? []),
        ),
        ...patternCauses(analysis.slowdown, measuredCases),
    ]
}

/**
 * The runs whose surroundings are worth reading for a slowdown: the newest run and the earlier runs it is judged
 * against, newest first and bounded, so one verdict never triggers an unbounded number of history reads.
 * @param analysis The trend, which names the newest run.
 * @param runs The history of the node.
 * @param limit The most runs to read.
 */
export function runsToInspect(analysis: TrendAnalysis, runs: readonly BenchmarkRun[], limit = 8): BenchmarkRun[] {
    if (analysis.slowdown === null) return []
    return runs
        .filter(hasResult)
        .filter((run) => run.report.testVersion === analysis.testVersion)
        .sort((left, right) => finishedAtOf(right) - finishedAtOf(left))
        .slice(0, limit)
}
