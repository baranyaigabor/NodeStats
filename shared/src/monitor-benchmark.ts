import { z } from 'zod'

/** Test cases an agent can run, in the order a run executes them. */
export const BENCHMARK_CASES = ['cpu', 'memory', 'disk'] as const

/** Shortest and longest wall clock budget a remote run may ask for. */
export const BENCHMARK_MIN_DURATION_MS = 10_000
export const BENCHMARK_MAX_DURATION_MS = 600_000

/** Budget used when the request does not name one, equal to the default limit of the agent. */
export const BENCHMARK_DEFAULT_DURATION_MS = 120_000

/** Time after the budget that an agent gets to deliver the report before the run counts as lost. */
export const BENCHMARK_LEASE_GRACE_MS = 60_000

/** Time the agent gets to confirm a cancellation before the server settles the run as cancelled. */
export const BENCHMARK_CANCEL_GRACE_MS = 30_000

/** Largest number of queued or running runs of one account at the same time. */
export const BENCHMARK_ACTIVE_RUNS_PER_ACCOUNT = 2

/** Number of finished runs kept per node. Older ones are removed when a new run is stored. */
export const BENCHMARK_HISTORY_PER_NODE = 100

/** Largest number of runs one comparison accepts. */
export const BENCHMARK_COMPARE_MAX_RUNS = 12

/** Wire version of the `benchmark` section and of the report the agent sends as command output. */
export const BENCHMARK_REPORT_VERSION = 1

const timestamp = z.iso.datetime({ offset: true })
const shortText = (max: number) => z.string().trim().min(1).max(max)

export const BenchmarkCaseSchema = z.enum(BENCHMARK_CASES)
export type BenchmarkCase = z.infer<typeof BenchmarkCaseSchema>

/**
 * What a run does. Every field is optional in a request: the agent fills in its standard test for the host.
 * The report carries the effective values.
 */
export const BenchmarkSettingsSchema = z
    .object({
        cases: z
            .array(BenchmarkCaseSchema)
            .min(1)
            .max(BENCHMARK_CASES.length)
            .refine((cases) => new Set(cases).size === cases.length, 'A test is selected twice'),
        cpuIterations: z.number().int().min(1).max(4_000_000_000),
        threads: z.number().int().min(1).max(256),
        memoryBytes: z.number().int().min(1_048_576).max(68_719_476_736),
        diskBytes: z.number().int().min(4096).max(68_719_476_736),
        blockBytes: z.number().int().min(4096).max(16_777_216),
        randomReads: z.number().int().min(0).max(100_000),
    })
    .partial()
export type BenchmarkSettings = z.infer<typeof BenchmarkSettingsSchema>

const BenchmarkMetricSchema = z.object({
    name: shortText(64),
    value: z.number().finite(),
    unit: z.string().trim().max(24),
})
export type BenchmarkMetric = z.infer<typeof BenchmarkMetricSchema>

/** How the disk test reached the device. Without direct I/O the page cache may serve reads from memory. */
export const BenchmarkIoModeSchema = z.object({
    directIo: z.boolean(),
    method: shortText(32),
    fallbackReason: z.string().trim().max(300).optional(),
})
export type BenchmarkIoMode = z.infer<typeof BenchmarkIoModeSchema>

export const BenchmarkCaseStatusSchema = z.enum(['ok', 'skipped', 'failed', 'cancelled'])
export type BenchmarkCaseStatus = z.infer<typeof BenchmarkCaseStatusSchema>

export const BenchmarkCaseResultSchema = z.object({
    case: BenchmarkCaseSchema,
    status: BenchmarkCaseStatusSchema,
    reason: z.string().trim().max(300).optional(),
    durationMs: z.number().int().min(0),
    metrics: z.array(BenchmarkMetricSchema).max(16).default([]),
    ioMode: BenchmarkIoModeSchema.optional(),
    checksum: z.string().max(128).optional(),
})
export type BenchmarkCaseResult = z.infer<typeof BenchmarkCaseResultSchema>

export const BenchmarkReportStatusSchema = z.enum(['completed', 'cancelled', 'failed'])

/** Result of one run as the agent stores and delivers it. */
export const BenchmarkReportSchema = z.object({
    version: z.number().int().min(1),
    runId: z.uuid(),
    testVersion: shortText(32),
    status: BenchmarkReportStatusSchema,
    startedAt: timestamp,
    finishedAt: timestamp,
    host: z.object({
        os: z.string().max(32),
        arch: z.string().max(32),
        logicalCores: z.number().int().min(1).max(4096),
    }),
    settings: BenchmarkSettingsSchema,
    cases: z.array(BenchmarkCaseResultSchema).max(BENCHMARK_CASES.length),
})
export type BenchmarkReport = z.infer<typeof BenchmarkReportSchema>

/** The `benchmark` sample section: the report of the last finished run, `null` until one finished. */
export const BenchmarkSectionSchema = z.object({
    version: z.number().int().min(1),
    lastResult: BenchmarkReportSchema.nullable(),
})
export type BenchmarkSection = z.infer<typeof BenchmarkSectionSchema>

/** Arguments of the `runBenchmark` command. The server supplies the run id, repeating it is a no-op. */
export const RunBenchmarkArgsSchema = z
    .object({
        runId: z.uuid(),
        maxDurationMs: z.number().int().min(BENCHMARK_MIN_DURATION_MS).max(BENCHMARK_MAX_DURATION_MS),
        settings: BenchmarkSettingsSchema.optional(),
    })
    .strict()

/** Arguments of the `cancelBenchmark` command. */
export const CancelBenchmarkArgsSchema = z.object({ runId: z.uuid() }).strict()

/** Body of the endpoint that starts a run. Starting is always an explicit request of the user. */
export const BenchmarkStartInputSchema = z
    .object({
        runId: z.uuid().optional(),
        maxDurationMs: RunBenchmarkArgsSchema.shape.maxDurationMs.optional(),
        settings: BenchmarkSettingsSchema.optional(),
    })
    .strict()
export type BenchmarkStartInput = z.infer<typeof BenchmarkStartInputSchema>

export const BENCHMARK_RUN_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired'] as const
export const BenchmarkRunStatusSchema = z.enum(BENCHMARK_RUN_STATUSES)
export type BenchmarkRunStatus = z.infer<typeof BenchmarkRunStatusSchema>

/** Run states that are final. A late report may still correct a run that failed with a `timeout`. */
export const BENCHMARK_FINAL_STATUSES = ['succeeded', 'failed', 'cancelled', 'expired'] as const

/** Stable reasons a run did not produce a result. */
export const BENCHMARK_FAILURE_CODES = [
    'agentRestarted',
    'timeout',
    'leaseExpired',
    'commandExpired',
    'dispatchLost',
    'policyDenied',
    'targetUnavailable',
    'agentError',
    'benchmarkFailed',
    'invalidReport',
    'capabilityRevoked',
    'cancelledByUser',
    'cancelUnconfirmed',
] as const

export const BenchmarkFailureSchema = z.object({
    code: z.string().min(1).max(64),
    message: z.string().max(400),
})
export type BenchmarkFailure = z.infer<typeof BenchmarkFailureSchema>

/** Public view of one run in the history of a node. */
export const BenchmarkRunSchema = z.object({
    id: z.uuid(),
    nodeId: z.uuid(),
    status: BenchmarkRunStatusSchema,
    testVersion: z.string().max(32).nullable(),
    requestedSettings: BenchmarkSettingsSchema,
    maxDurationMs: z.number().int(),
    cancelRequested: z.boolean(),
    failure: BenchmarkFailureSchema.nullable(),
    report: BenchmarkReportSchema.nullable(),
    createdAt: timestamp,
    startedAt: timestamp.nullable(),
    finishedAt: timestamp.nullable(),
    leaseUntil: timestamp.nullable(),
})
export type BenchmarkRun = z.infer<typeof BenchmarkRunSchema>

export const BenchmarkHistorySchema = z.object({
    runs: z.array(BenchmarkRunSchema).max(BENCHMARK_HISTORY_PER_NODE),
})
export type BenchmarkHistory = z.infer<typeof BenchmarkHistorySchema>

/** Query of the comparison endpoint: the runs to compare, across nodes or within one node. */
export const BenchmarkCompareQuerySchema = z.object({
    runIds: z
        .string()
        .transform((value) => value.split(',').filter(Boolean))
        .pipe(z.array(z.uuid()).min(1).max(BENCHMARK_COMPARE_MAX_RUNS)),
})

/** Why a set of runs cannot be compared. */
export const BENCHMARK_INCOMPARABLE_REASONS = ['noResults', 'testVersion', 'tooFewRuns'] as const
export type BenchmarkIncomparableReason = (typeof BENCHMARK_INCOMPARABLE_REASONS)[number]

export const BenchmarkComparedRunSchema = z.object({
    runId: z.uuid(),
    nodeId: z.uuid(),
    nodeName: z.string().max(120),
    finishedAt: timestamp.nullable(),
    testVersion: z.string().max(32).nullable(),
    settings: BenchmarkSettingsSchema,
    ioMode: BenchmarkIoModeSchema.nullable(),
    hasResult: z.boolean(),
    note: z.string().max(200).nullable(),
})
export type BenchmarkComparedRun = z.infer<typeof BenchmarkComparedRunSchema>

export const BenchmarkMetricDirectionSchema = z.enum(['higherIsBetter', 'lowerIsBetter', 'neutral'])
export type BenchmarkMetricDirection = z.infer<typeof BenchmarkMetricDirectionSchema>

export const BenchmarkComparedMetricSchema = z.object({
    case: BenchmarkCaseSchema,
    name: z.string().max(64),
    unit: z.string().max(24),
    direction: BenchmarkMetricDirectionSchema,
    values: z.array(z.object({ runId: z.uuid(), value: z.number().nullable() })),
    bestRunId: z.uuid().nullable(),
})
export type BenchmarkComparedMetric = z.infer<typeof BenchmarkComparedMetricSchema>

/** Side by side result of runs of one test version. Runs of different versions are reported as not comparable. */
export const BenchmarkComparisonSchema = z.object({
    comparable: z.boolean(),
    reason: z.enum(BENCHMARK_INCOMPARABLE_REASONS).nullable(),
    testVersion: z.string().max(32).nullable(),
    versions: z.array(z.string().max(32)),
    runs: z.array(BenchmarkComparedRunSchema),
    metrics: z.array(BenchmarkComparedMetricSchema),
    differingSettings: z.array(z.string().max(32)),
    mixedIoModes: z.boolean(),
})
export type BenchmarkComparison = z.infer<typeof BenchmarkComparisonSchema>

/** One run handed to {@link compareBenchmarkRuns}, together with the display name of its node. */
export type BenchmarkComparable = Pick<BenchmarkRun, 'id' | 'nodeId' | 'status' | 'report' | 'finishedAt'> & {
    nodeName: string
}

const HIGHER_IS_BETTER_UNITS = /\/s$|^ops$|^score$|^points$/i
const LOWER_IS_BETTER_UNITS = /^(ns|us|µs|ms|s|sec|seconds)$/i

/** Whether a larger value of the metric is better, judged by its unit. Unknown units are not ranked. */
export function metricDirection(unit: string): BenchmarkMetricDirection {
    if (HIGHER_IS_BETTER_UNITS.test(unit)) return 'higherIsBetter'
    if (LOWER_IS_BETTER_UNITS.test(unit)) return 'lowerIsBetter'
    return 'neutral'
}

function diskMode(report: BenchmarkReport): BenchmarkIoMode | null {
    return report.cases.find((result) => result.case === 'disk')?.ioMode ?? null
}

function usable(run: BenchmarkComparable): run is BenchmarkComparable & { report: BenchmarkReport } {
    return run.status === 'succeeded' && run.report !== null
}

function skipReason(run: BenchmarkComparable): string {
    return `The run did not succeed (${run.status})`
}

function sameSettings(left: BenchmarkSettings, right: BenchmarkSettings): string[] {
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]) as Set<keyof BenchmarkSettings>
    return [...keys].filter((key) => JSON.stringify(left[key]) !== JSON.stringify(right[key])).sort()
}

function bestRun(
    values: readonly { runId: string; value: number | null }[],
    direction: BenchmarkMetricDirection,
): string | null {
    const measured = values.filter((entry): entry is { runId: string; value: number } => entry.value !== null)
    if (direction === 'neutral' || measured.length < 2) return null
    const sign = direction === 'higherIsBetter' ? 1 : -1
    const best = measured.reduce((top, entry) => (sign * entry.value > sign * top.value ? entry : top))
    return measured.every((entry) => entry.value === best.value) ? null : best.runId
}

function metricsOf(runs: readonly (BenchmarkComparable & { report: BenchmarkReport })[]): BenchmarkComparedMetric[] {
    const keys = new Map<string, { case: BenchmarkCase; name: string; unit: string }>()
    for (const run of runs) {
        for (const result of run.report.cases) {
            for (const metric of result.metrics) {
                const key = `${result.case}\u0000${metric.name}\u0000${metric.unit}`
                if (!keys.has(key)) keys.set(key, { case: result.case, name: metric.name, unit: metric.unit })
            }
        }
    }
    return [...keys.values()].map((key) => {
        const direction = metricDirection(key.unit)
        const values = runs.map((run) => {
            const found = run.report.cases
                .find((result) => result.case === key.case && result.status === 'ok')
                ?.metrics.find((metric) => metric.name === key.name && metric.unit === key.unit)
            return { runId: run.id, value: found?.value ?? null }
        })
        return { ...key, direction, values, bestRunId: bestRun(values, direction) }
    })
}

function comparedRun(run: BenchmarkComparable): BenchmarkComparedRun {
    const report = run.report
    return {
        runId: run.id,
        nodeId: run.nodeId,
        nodeName: run.nodeName,
        finishedAt: run.finishedAt,
        testVersion: report?.testVersion ?? null,
        settings: report?.settings ?? {},
        ioMode: report ? diskMode(report) : null,
        hasResult: usable(run),
        note: usable(run) ? null : skipReason(run),
    }
}

function incomparableReason(usableCount: number, versionCount: number): BenchmarkIncomparableReason | null {
    if (usableCount === 0) return 'noResults'
    if (versionCount > 1) return 'testVersion'
    return usableCount < 2 ? 'tooFewRuns' : null
}

/**
 * Lines up the results of finished runs of one test version. Results of different versions are never
 * merged: the comparison is flagged `testVersion`, lists the versions and carries no metrics. Settings and
 * disk I/O modes that differ between runs are reported so the reader can judge the comparison.
 */
export function compareBenchmarkRuns(runs: readonly BenchmarkComparable[]): BenchmarkComparison {
    const usableRuns = runs.filter(usable)
    const versions = [...new Set(usableRuns.map((run) => run.report.testVersion))].sort()
    const reason = incomparableReason(usableRuns.length, versions.length)
    const sameVersion = reason === null || reason === 'tooFewRuns'
    const [first, ...rest] = usableRuns
    const differing = new Set<string>()
    if (first && sameVersion) {
        for (const run of rest)
            sameSettings(first.report.settings, run.report.settings).forEach((key) => differing.add(key))
    }
    const modes = new Set(usableRuns.map((run) => JSON.stringify(diskMode(run.report)?.directIo ?? null)))
    return {
        comparable: reason === null,
        reason,
        testVersion: versions.length === 1 ? (versions[0] ?? null) : null,
        versions,
        runs: runs.map(comparedRun),
        metrics: sameVersion ? metricsOf(usableRuns) : [],
        differingSettings: [...differing].sort(),
        mixedIoModes: sameVersion && modes.size > 1,
    }
}

/** Short reason shown for a run that has none of its own: how the run ended in words. */
export function benchmarkFailureReason(report: BenchmarkReport): string {
    const failed = report.cases.find((result) => result.status === 'failed' || result.status === 'cancelled')
    if (failed?.reason) return `${failed.case}: ${failed.reason}`
    return report.status === 'cancelled' ? 'The run was cancelled' : 'The run failed'
}
