import { z } from 'zod'
import {
    BenchmarkModeSchema,
    BenchmarkStopReasonSchema,
    BenchmarkWorkloadSchema,
    BENCHMARK_WORKLOADS,
    type BenchmarkMode,
} from './sections/benchmark-load.js'
import {
    BENCHMARK_CASES,
    BenchmarkCaseSchema,
    BenchmarkCaseStatusSchema,
    BenchmarkIoModeSchema,
    BenchmarkReportSchema as AgentBenchmarkReportSchema,
    BenchmarkSettingsSchema as AgentBenchmarkSettingsSchema,
    type BenchmarkCase,
} from './sections/workloads.js'

/**
 * Time the agent lets one run last. The agent stops every run at this limit itself and a command cannot change
 * it, so the server uses it as the budget of every run.
 */
export const BENCHMARK_RUN_BUDGET_MS = 120_000

/** The shortest and the longest load phase of a stress or stability run, in seconds. */
export const BENCHMARK_MIN_LOAD_SECONDS = 10
export const BENCHMARK_MAX_LOAD_SECONDS = 1800

/** The load phase of a stress or stability run that names no duration, as the agent defaults it. */
export const BENCHMARK_DEFAULT_LOAD_SECONDS = 300

/** The longest cool-down after a stress run. It ends earlier once the machine is back near its starting temperature. */
export const BENCHMARK_COOL_DOWN_MS = 300_000

/** Time a load run gets on top of its load phase and cool-down to start, stop and write its report. */
export const BENCHMARK_LOAD_SLACK_MS = 30_000

/** Time that must pass between the end of one load run of a node and the start of the next. */
export const BENCHMARK_MIN_REST_MS = 600_000

/** The agent holds the lease of a running load run open by this long after every sign of life of its channel. */
export const BENCHMARK_HEARTBEAT_LEASE_MS = 90_000

/** The lease of a running load run is extended at this interval while the control channel of the agent is alive. */
export const BENCHMARK_HEARTBEAT_INTERVAL_MS = 30_000

/** The version lines of the load modes. Results of different lines are never compared with each other. */
export const BENCHMARK_STRESS_TEST_VERSION = 'stress-1'
export const BENCHMARK_STABILITY_TEST_VERSION = 'stability-1'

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

/** Limits of the agent. It refuses settings beyond them and never clamps, so the server refuses them first. */
export const BENCHMARK_MAX_THREADS = 8
export const BENCHMARK_MAX_LOAD_THREADS = 64
export const BENCHMARK_MIN_MEMORY_BYTES = 1_048_576
export const BENCHMARK_MAX_MEMORY_BYTES = 536_870_912
export const BENCHMARK_MAX_DISK_BYTES = 1_073_741_824
export const BENCHMARK_BLOCK_ALIGNMENT_BYTES = 4096
export const BENCHMARK_STANDARD_BLOCK_BYTES = 1_048_576

const timestamp = z.iso.datetime({ offset: true })

export type BenchmarkCaseStatus = z.infer<typeof BenchmarkCaseStatusSchema>
export type BenchmarkIoMode = z.infer<typeof BenchmarkIoModeSchema>

function diskSettingsAreAligned(settings: { diskBytes?: number; blockBytes?: number }): boolean {
    const block = settings.blockBytes ?? BENCHMARK_STANDARD_BLOCK_BYTES
    if (settings.blockBytes !== undefined && settings.blockBytes % BENCHMARK_BLOCK_ALIGNMENT_BYTES !== 0) return false
    return settings.diskBytes === undefined || (settings.diskBytes >= block && settings.diskBytes % block === 0)
}

const ALIGNMENT_MESSAGE = 'The disk size must be a multiple of the block size and the block size a multiple of 4096'

const LOAD_ONLY_FIELDS = ['durationSeconds', 'workloads', 'verifyResults', 'allowOnBattery'] as const

const requestSettings = z
    .object({
        mode: BenchmarkModeSchema,
        cases: z
            .array(BenchmarkCaseSchema)
            .min(1)
            .max(BENCHMARK_CASES.length)
            .refine((cases) => new Set(cases).size === cases.length, 'A test is selected twice'),
        cpuIterations: z.number().int().min(1).max(4_000_000_000),
        threads: z.number().int().min(1).max(BENCHMARK_MAX_LOAD_THREADS),
        memoryBytes: z.number().int().min(BENCHMARK_MIN_MEMORY_BYTES).max(BENCHMARK_MAX_MEMORY_BYTES),
        diskBytes: z.number().int().min(BENCHMARK_BLOCK_ALIGNMENT_BYTES).max(BENCHMARK_MAX_DISK_BYTES),
        blockBytes: z.number().int().min(BENCHMARK_BLOCK_ALIGNMENT_BYTES).max(16_777_216),
        randomReads: z.number().int().min(0).max(100_000),
        durationSeconds: z.number().int().min(BENCHMARK_MIN_LOAD_SECONDS).max(BENCHMARK_MAX_LOAD_SECONDS),
        workloads: z
            .array(BenchmarkWorkloadSchema)
            .min(1)
            .max(BENCHMARK_WORKLOADS.length)
            .refine((workloads) => new Set(workloads).size === workloads.length, 'A workload is selected twice'),
        verifyResults: z.boolean(),
        allowOnBattery: z.boolean(),
    })
    .partial()

type RequestShape = z.infer<typeof requestSettings>

/** The mode a request asks for. A request without a mode is the standard test. */
export function benchmarkModeOf(settings: { mode?: BenchmarkMode }): BenchmarkMode {
    return settings.mode ?? 'standard'
}

function modeIssue(settings: RequestShape): string | null {
    if (benchmarkModeOf(settings) === 'standard') {
        const stray = LOAD_ONLY_FIELDS.find((field) => settings[field] !== undefined)
        if (stray) return `The setting ${stray} needs the stress or the stability mode`
        return settings.threads !== undefined && settings.threads > BENCHMARK_MAX_THREADS
            ? `The standard test runs at most ${BENCHMARK_MAX_THREADS} threads`
            : null
    }
    return settings.cases === undefined ? null : 'The stress and stability modes choose their tests with workloads'
}

/**
 * What a run does. Every field is optional in a request: the agent fills in its standard test for the host.
 * The bounds are the limits of the agent, which refuses settings outside them. The load settings only belong to
 * the stress and stability modes and the tests of those modes follow from their workloads.
 */
export const BenchmarkRequestSettingsSchema = requestSettings
    .refine(diskSettingsAreAligned, ALIGNMENT_MESSAGE)
    .superRefine((settings, context) => {
        const issue = modeIssue(settings)
        if (issue) context.addIssue({ code: 'custom', message: issue })
    })
export type BenchmarkRequestSettings = z.infer<typeof BenchmarkRequestSettingsSchema>

/**
 * The most a run of these settings may last: the load phase plus the cool-down and the slack of a load run, or the
 * budget of the standard test. The agent bounds the run with the same figure.
 *
 * @param settings The requested or the effective settings.
 * @returns The budget in milliseconds.
 */
export function benchmarkBudgetMs(settings: { mode?: BenchmarkMode; durationSeconds?: number }): number {
    const load = (settings.durationSeconds ?? BENCHMARK_DEFAULT_LOAD_SECONDS) * 1000
    const mode = benchmarkModeOf(settings)
    switch (mode) {
        case 'standard':
            return BENCHMARK_RUN_BUDGET_MS
        case 'stress':
            return load + BENCHMARK_COOL_DOWN_MS + BENCHMARK_LOAD_SLACK_MS
        case 'stability':
            return load + BENCHMARK_LOAD_SLACK_MS
        default: {
            const unreachable: never = mode
            return unreachable
        }
    }
}

/** The effective settings a report states. Tolerant of a missing field, the agent normally sends all of them. */
export const BenchmarkReportedSettingsSchema = AgentBenchmarkSettingsSchema.partial()
export type BenchmarkReportedSettings = z.infer<typeof BenchmarkReportedSettingsSchema>

/** Result of one run as the agent stores and delivers it. The run id may be any id the agent accepts. */
export const BenchmarkRunReportSchema = AgentBenchmarkReportSchema.extend({ settings: BenchmarkReportedSettingsSchema })
export type BenchmarkRunReport = z.infer<typeof BenchmarkRunReportSchema>

/**
 * Arguments of the `runBenchmark` command, flat as the agent reads them. The server supplies the run id and the
 * agent never measures a run id twice. The time budget is no argument: the agent bounds every run itself.
 */
export const RunBenchmarkArgsSchema = z
    .object({ runId: z.uuid(), ...requestSettings.shape })
    .strict()
    .refine(diskSettingsAreAligned, ALIGNMENT_MESSAGE)
    .superRefine((args, context) => {
        const issue = modeIssue(args)
        if (issue) context.addIssue({ code: 'custom', message: issue })
    })

/** Arguments of the `cancelBenchmark` command. */
export const CancelBenchmarkArgsSchema = z.object({ runId: z.uuid() }).strict()

/** Body of the endpoint that starts a run. Starting is always an explicit request of the user. */
export const BenchmarkStartInputSchema = z
    .object({
        runId: z.uuid().optional(),
        settings: BenchmarkRequestSettingsSchema.optional(),
    })
    .strict()
export type BenchmarkStartInput = z.infer<typeof BenchmarkStartInputSchema>

export const BENCHMARK_RUN_STATES = ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired'] as const
export const BenchmarkRunStateSchema = z.enum(BENCHMARK_RUN_STATES)
export type BenchmarkRunState = z.infer<typeof BenchmarkRunStateSchema>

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
    'timeBudget',
    'benchmarkVerificationFailed',
    'benchmarkResting',
    'benchmarkTemperature',
    'benchmarkThermal',
    'benchmarkSpeedLimit',
    'benchmarkBattery',
    'benchmarkMemory',
    'benchmarkDisk',
    'benchmarkChannelLost',
] as const

/** The failure code of a run the agent stopped on its own for a safety reason, by the reason it reports. */
export const BENCHMARK_STOP_FAILURE_CODES = {
    cancelled: 'cancelledByUser',
    timeBudget: 'timeBudget',
    temperature: 'benchmarkTemperature',
    thermalCritical: 'benchmarkThermal',
    speedLimit: 'benchmarkSpeedLimit',
    onBattery: 'benchmarkBattery',
    lowMemory: 'benchmarkMemory',
    lowDisk: 'benchmarkDisk',
    channelLost: 'benchmarkChannelLost',
} as const satisfies Record<z.infer<typeof BenchmarkStopReasonSchema>, (typeof BENCHMARK_FAILURE_CODES)[number]>

export const BenchmarkFailureSchema = z.object({
    code: z.string().min(1).max(64),
    message: z.string().max(400),
})
export type BenchmarkFailure = z.infer<typeof BenchmarkFailureSchema>

/** Public view of one run in the history of a node. */
export const BenchmarkRunSchema = z.object({
    id: z.uuid(),
    nodeId: z.uuid(),
    status: BenchmarkRunStateSchema,
    testVersion: z.string().max(32).nullable(),
    requestedSettings: BenchmarkRequestSettingsSchema,
    maxDurationMs: z.number().int(),
    cancelRequested: z.boolean(),
    failure: BenchmarkFailureSchema.nullable(),
    report: BenchmarkRunReportSchema.nullable(),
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
    settings: BenchmarkReportedSettingsSchema,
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

const HIGHER_IS_BETTER_UNITS = /\/s$|^iops$|^ops$|^score$|^points$/i
const LOWER_IS_BETTER_UNITS = /^(ns|us|µs|ms|s|sec|seconds)$/i

/** Whether a larger value of the metric is better, judged by its unit. Unknown units are not ranked. */
export function metricDirection(unit: string): BenchmarkMetricDirection {
    if (HIGHER_IS_BETTER_UNITS.test(unit)) return 'higherIsBetter'
    if (LOWER_IS_BETTER_UNITS.test(unit)) return 'lowerIsBetter'
    return 'neutral'
}

function diskMode(report: BenchmarkRunReport): BenchmarkIoMode | null {
    return report.cases.find((result) => result.case === 'disk')?.ioMode ?? null
}

function usable(run: BenchmarkComparable): run is BenchmarkComparable & { report: BenchmarkRunReport } {
    return run.status === 'succeeded' && run.report !== null
}

function skipReason(run: BenchmarkComparable): string {
    return `The run did not succeed (${run.status})`
}

function sameSettings(left: BenchmarkReportedSettings, right: BenchmarkReportedSettings): string[] {
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]) as Set<keyof BenchmarkReportedSettings>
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

function metricsOf(runs: readonly (BenchmarkComparable & { report: BenchmarkRunReport })[]): BenchmarkComparedMetric[] {
    const keys = new Map<string, { case: BenchmarkCase; name: string; unit: string }>()
    for (const run of runs) {
        for (const result of run.report.cases) {
            for (const metric of result.metrics ?? []) {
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
                ?.metrics?.find((metric) => metric.name === key.name && metric.unit === key.unit)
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

/** Why a load run stopped early, from its report, or `null` for a run that ended as planned or is a standard run. */
export function benchmarkStopReason(report: BenchmarkRunReport): z.infer<typeof BenchmarkStopReasonSchema> | null {
    return report.stress?.stopReason ?? report.stability?.stopReason ?? null
}

/** Whether the report of a load run found results that were wrong. */
export function benchmarkVerificationFailed(report: BenchmarkRunReport): boolean {
    const verification = report.stress?.verification ?? report.stability?.verification
    return verification !== undefined && !verification.passed
}

/** Short reason shown for a run that has none of its own: how the run ended in words. */
export function benchmarkFailureReason(report: BenchmarkRunReport): string {
    const failed = report.cases.find((result) => result.status === 'failed' || result.status === 'cancelled')
    if (failed?.reason) return `${failed.case}: ${failed.reason}`
    return report.status === 'cancelled' ? 'The run was cancelled' : 'The run failed'
}
