import { z } from 'zod'

/** Largest number of points of the per-second series a stress report carries. */
export const BENCHMARK_MAX_SERIES_POINTS = 1800

/** Largest number of points of the live series: the last seconds of a running stress test. */
export const BENCHMARK_LIVE_WINDOW_POINTS = 300

/** Most mismatches a verification keeps with their location. Further ones are only counted. */
export const BENCHMARK_MAX_RECORDED_MISMATCHES = 32

const MAX_TEXT = 512
const text = z.string().max(MAX_TEXT)
const unsignedInteger = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const seconds = z.number().int().min(0).max(86_400)
const series = <Item extends z.ZodType>(item: Item) => z.array(item).max(BENCHMARK_MAX_SERIES_POINTS)

/** The three tests a load run can exercise. */
export const BENCHMARK_LOAD_CASES = ['cpu', 'memory', 'disk'] as const
const LoadCaseSchema = z.enum(BENCHMARK_LOAD_CASES)

/** The kinds of run. `standard` is the fixed comparable test, the others hold a sustained load. */
export const BENCHMARK_MODES = ['standard', 'stress', 'stability'] as const
export const BenchmarkModeSchema = z.enum(BENCHMARK_MODES)
export type BenchmarkMode = z.infer<typeof BenchmarkModeSchema>

/** The loads a stress or stability run applies. `combined` is the processor and the memory together. */
export const BENCHMARK_WORKLOADS = ['cpu', 'memory', 'disk', 'combined'] as const
export const BenchmarkWorkloadSchema = z.enum(BENCHMARK_WORKLOADS)
export type BenchmarkWorkload = z.infer<typeof BenchmarkWorkloadSchema>

/**
 * Why a load run ended before its planned load phase did. `cancelled` and `timeBudget` are requests and limits,
 * every other reason is a safety stop of the agent.
 */
export const BENCHMARK_STOP_REASONS = [
    'cancelled',
    'timeBudget',
    'temperature',
    'thermalCritical',
    'speedLimit',
    'onBattery',
    'lowMemory',
    'lowDisk',
    'channelLost',
] as const
export const BenchmarkStopReasonSchema = z.enum(BENCHMARK_STOP_REASONS)
export type BenchmarkStopReason = z.infer<typeof BenchmarkStopReasonSchema>

/** One result that was computed or stored wrongly, with where it was found. */
export const BenchmarkMismatchSchema = z.object({
    case: LoadCaseSchema,
    worker: unsignedInteger.optional(),
    offset: unsignedInteger.optional(),
    pattern: text.optional(),
    expected: z.string().max(32),
    actual: z.string().max(32),
})
export type BenchmarkMismatch = z.infer<typeof BenchmarkMismatchSchema>

/** The outcome of the verification of a run. It passed when nothing was wrong. */
export const BenchmarkVerificationSchema = z.object({
    passed: z.boolean(),
    totalMismatches: unsignedInteger,
    cases: z.array(z.object({ case: LoadCaseSchema, mismatches: unsignedInteger })).max(LoadCaseSchema.options.length),
    recorded: z.array(BenchmarkMismatchSchema).max(BENCHMARK_MAX_RECORDED_MISMATCHES),
})
export type BenchmarkVerification = z.infer<typeof BenchmarkVerificationSchema>

const SENSOR_GROUPS = ['cpu', 'gpu', 'soc'] as const
const THERMAL_SOURCES = ['macosThermalState', 'linuxThrottleCounter', 'windowsSpeedLimit'] as const

/** The speed figures of one workload of a stress run. */
export const BenchmarkWorkloadFiguresSchema = z.object({
    case: LoadCaseSchema,
    unit: z.string().min(1).max(16),
    burst: z.number().min(0),
    sustained: z.number().min(0),
    sustainedRatioPercent: z.number().min(0),
    timeToThrottleSeconds: seconds.optional(),
})

/** Everything a stress report states besides the series. */
export const BenchmarkStressFiguresSchema = z.object({
    workloads: z.array(BenchmarkWorkloadFiguresSchema).max(LoadCaseSchema.options.length),
    temperatures: z
        .array(
            z.object({
                group: z.enum(SENSOR_GROUPS),
                peakCelsius: z.number(),
                steadyCelsius: z.number(),
            }),
        )
        .max(SENSOR_GROUPS.length),
    thermalStateReached: z
        .object({ source: z.enum(THERMAL_SOURCES), level: z.number().int().min(0).max(3) })
        .optional(),
    fan: z.object({ idleRpm: unsignedInteger, peakRpm: unsignedInteger, steadyRpm: unsignedInteger }).optional(),
    recovery: z.object({ seconds, recovered: z.boolean() }).optional(),
    interference: z
        .object({ sharePercent: z.number().min(0), averagePercent: z.number().min(0), warning: z.boolean() })
        .optional(),
})
export type BenchmarkStressFigures = z.infer<typeof BenchmarkStressFiguresSchema>

/**
 * The signals of a run on one time axis. Point `i` ends `(i + 1) * intervalSeconds` seconds after the load started
 * and the first `loadPoints` points belong to the load phase. A signal the machine cannot read is `null`.
 */
export const BenchmarkSeriesSchema = z.object({
    intervalSeconds: z.number().int().min(1).max(86_400),
    points: z.number().int().min(0).max(BENCHMARK_MAX_SERIES_POINTS),
    loadPoints: z.number().int().min(0).max(BENCHMARK_MAX_SERIES_POINTS),
    throughput: z
        .array(
            z.object({
                case: LoadCaseSchema,
                unit: z.string().min(1).max(16),
                values: series(z.number().nullable()),
            }),
        )
        .max(LoadCaseSchema.options.length),
    temperatureCelsius: z
        .array(z.object({ group: z.enum(SENSOR_GROUPS), values: series(z.number().nullable()) }))
        .max(SENSOR_GROUPS.length),
    thermalLevel: series(z.number().int().min(0).max(3).nullable()),
    fanRpm: series(unsignedInteger.nullable()),
    otherCpuPercent: series(z.number().nullable()),
})
export type BenchmarkSeries = z.infer<typeof BenchmarkSeriesSchema>

/** The stress part of a report: figures, series and the one sentence verdict. */
export const BenchmarkStressReportSchema = z.object({
    stopReason: BenchmarkStopReasonSchema.optional(),
    loadSeconds: seconds,
    coolDownSeconds: seconds,
    figures: BenchmarkStressFiguresSchema,
    series: BenchmarkSeriesSchema,
    verification: BenchmarkVerificationSchema.optional(),
    verdict: z.string().max(400),
})
export type BenchmarkStressReport = z.infer<typeof BenchmarkStressReportSchema>

/** The parts of a running stress test: the load phase and the cool-down after it. */
export const BENCHMARK_LIVE_PHASES = ['load', 'coolDown'] as const
export const BenchmarkLivePhaseSchema = z.enum(BENCHMARK_LIVE_PHASES)
export type BenchmarkLivePhase = z.infer<typeof BenchmarkLivePhaseSchema>

/**
 * The reference speed and the throttle point of one workload of a running stress test. `burst` is the median of the
 * first ten seconds and appears once ten seconds were measured. `timeToThrottleSeconds` is the second since the load
 * started after which the speed stayed under 90% of the burst, as far as the run can tell, and may disappear again
 * when the speed recovers.
 */
export const BenchmarkLiveWorkloadSchema = z.object({
    case: LoadCaseSchema,
    unit: z.string().min(1).max(16),
    burst: z.number().min(0),
    timeToThrottleSeconds: seconds.optional(),
})
export type BenchmarkLiveWorkload = z.infer<typeof BenchmarkLiveWorkloadSchema>

const liveSeries = <Item extends z.ZodType>(item: Item) => z.array(item).max(BENCHMARK_LIVE_WINDOW_POINTS)

/**
 * The state of a stress test that is measuring right now. The series is the last `BENCHMARK_LIVE_WINDOW_POINTS`
 * seconds at one second per point: point `i` ends `windowStartSeconds + i + 1` seconds after the load started.
 * `elapsedSeconds` counts the cool-down too. The record is refreshed every few seconds and is only meaningful while
 * `updatedAt` is recent.
 */
export const BenchmarkLiveSchema = z.object({
    runId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    mode: BenchmarkModeSchema,
    phase: BenchmarkLivePhaseSchema,
    startedAt: z.iso.datetime({ offset: true }),
    updatedAt: z.iso.datetime({ offset: true }),
    elapsedSeconds: seconds,
    plannedLoadSeconds: seconds,
    windowStartSeconds: seconds,
    workloads: z.array(BenchmarkLiveWorkloadSchema).max(LoadCaseSchema.options.length),
    series: z.object({
        intervalSeconds: z.number().int().min(1).max(86_400),
        points: z.number().int().min(0).max(BENCHMARK_LIVE_WINDOW_POINTS),
        loadPoints: z.number().int().min(0).max(BENCHMARK_LIVE_WINDOW_POINTS),
        throughput: z
            .array(
                z.object({
                    case: LoadCaseSchema,
                    unit: z.string().min(1).max(16),
                    values: liveSeries(z.number().nullable()),
                }),
            )
            .max(LoadCaseSchema.options.length),
        temperatureCelsius: z
            .array(z.object({ group: z.enum(SENSOR_GROUPS), values: liveSeries(z.number().nullable()) }))
            .max(SENSOR_GROUPS.length),
        thermalLevel: liveSeries(z.number().int().min(0).max(3).nullable()),
        fanRpm: liveSeries(unsignedInteger.nullable()),
        otherCpuPercent: liveSeries(z.number().nullable()),
    }),
})
export type BenchmarkLive = z.infer<typeof BenchmarkLiveSchema>

/** Whether the operating system let the agent pin each worker to its own core. */
export const BENCHMARK_PINNING_STATES = ['pinned', 'partial', 'unsupported'] as const

/** The stability part of a report: what was verified, how often and what was wrong. */
export const BenchmarkStabilityReportSchema = z.object({
    stopReason: BenchmarkStopReasonSchema.optional(),
    durationSeconds: seconds,
    verification: BenchmarkVerificationSchema,
    pinning: z.enum(BENCHMARK_PINNING_STATES),
    cpuWorkers: unsignedInteger,
    memoryBytes: unsignedInteger,
    diskBytes: unsignedInteger,
    patterns: z.array(z.object({ pattern: z.string().max(64), passes: unsignedInteger })).max(16),
    peakCelsius: z.number().optional(),
    verdict: z.string().max(400),
})
export type BenchmarkStabilityReport = z.infer<typeof BenchmarkStabilityReportSchema>
