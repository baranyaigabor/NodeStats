import { z } from 'zod'
import { WorkloadInventorySectionSchema } from '../monitor-drift.js'
import { withSectionMeta } from '../monitor-sections.js'
import { ServiceMapEdgeSchema, ServiceMapSectionSchema } from '../monitor-service-map.js'

/** Wire version of every payload of the workload sections. A new vocabulary value is announced by a new version. */
export const WORKLOAD_SECTION_VERSION = 1

/** Most container records of one `workloadDeep` report. The ones that need attention come first. */
export const WORKLOAD_DEEP_MAX_CONTAINERS = 200

/** Most claim records of one `workloadDeep` report. */
export const WORKLOAD_DEEP_MAX_CLAIMS = 60

/** Most resources one `cleanupInventory` report lists. The summary always covers every candidate. */
export const CLEANUP_INVENTORY_MAX_RESOURCES = 300

/** Most images of one `imageFreshness` report. */
export const IMAGE_FRESHNESS_MAX_IMAGES = 100

/** Most `observed` edges one `serviceMap` report carries. The ones with the most connections come first. */
export const SERVICE_MAP_MAX_OBSERVED_EDGES = 300

/** Name of the capability that lets the agent read the established TCP connections for observed edges. */
export const TRAFFIC_SUMMARY_CAPABILITY = 'trafficSummary'

/** Key of the agent configuration file that grants the capability. It is off by default. */
export const TRAFFIC_SUMMARY_CONFIG_KEY = 'allow_traffic_summary'

/** Most stored results the agent keeps of its benchmark. */
export const BENCHMARK_MAX_STORED_RESULTS = 20

const MAX_TEXT = 512
const MAX_ID = 512

const text = z.string().max(MAX_TEXT)
const identifier = z.string().min(1).max(MAX_ID)
const unsignedInteger = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const timestamp = z.iso.datetime({ offset: true })

/** Whether a source could be read. `unsupported` is a final answer, `denied` and `unknown` are not. */
export const WORKLOAD_ACCESS_STATES = ['available', 'unavailable', 'denied', 'unsupported', 'unknown'] as const
export const WorkloadAccessSchema = z.enum(WORKLOAD_ACCESS_STATES).catch('unknown')
export type WorkloadAccess = z.infer<typeof WorkloadAccessSchema>

/** What the agent could read from each container engine in one collection. */
export const WorkloadEnginesSchema = z.object({
    docker: WorkloadAccessSchema.optional(),
    kubernetes: WorkloadAccessSchema.optional(),
})
export type WorkloadEngines = z.infer<typeof WorkloadEnginesSchema>

const sectionHeader = {
    version: z.number().int().min(1).optional(),
    engines: WorkloadEnginesSchema.optional(),
    /** `false` when an engine could not be read or a list was cut. A missing object then proves nothing. */
    complete: z.boolean().optional(),
}

/** Where a container is in its life. */
export const CONTAINER_RUN_STATES = [
    'created',
    'running',
    'paused',
    'restarting',
    'waiting',
    'terminated',
    'exited',
    'dead',
    'removing',
    'unknown',
] as const
export const ContainerRunStateSchema = z.enum(CONTAINER_RUN_STATES).catch('unknown')
export type ContainerRunState = z.infer<typeof ContainerRunStateSchema>

/** The current Kubernetes waiting condition of a container, kept apart from the exit of its last run. */
export const ContainerWaitingSchema = z.object({
    reason: text,
    message: text.optional(),
})

/** How the most recent finished run of a container instance ended. */
export const ContainerExitSchema = z.object({
    code: z.number().int(),
    reason: text,
    oomKilled: z.boolean(),
    signal: z.number().int().optional(),
    message: text.optional(),
    finishedAt: timestamp.optional(),
})

/**
 * One container with its exit and waiting details. `id` is the stable logical name
 * (`engine/cluster/namespace/kind/name`). A new `instance` under the same `id` is a new generation whose
 * counters and exit belong to it alone.
 */
export const ContainerStateSchema = z.object({
    id: identifier,
    engine: z.string().max(32).optional(),
    namespace: z.string().max(MAX_ID).optional(),
    name: z.string().max(MAX_ID).optional(),
    instance: z.string().max(MAX_ID).optional(),
    state: ContainerRunStateSchema.optional(),
    restartCount: unsignedInteger.optional(),
    startedAt: timestamp.optional(),
    waiting: ContainerWaitingSchema.optional(),
    lastExit: ContainerExitSchema.optional(),
})
export type ContainerState = z.infer<typeof ContainerStateSchema>

/** Whether usage numbers of a claim exist. Numbers are only present for `measured`. */
export const CLAIM_USAGE_STATES = ['measured', 'notMounted', 'unavailable', 'unknown'] as const
export const ClaimUsageStateSchema = z.enum(CLAIM_USAGE_STATES).catch('unknown')

/** Measured usage of a claim. The percentage only ever comes from here, never from the claim size. */
export const ClaimUsageSchema = z.object({
    state: ClaimUsageStateSchema,
    usedBytes: unsignedInteger.optional(),
    capacityBytes: unsignedInteger.optional(),
    availableBytes: unsignedInteger.optional(),
    percent: z.number().min(0).max(100).optional(),
})

/** A persistent volume claim. The request and the provisioned size describe the claim, not its usage. */
export const ClaimStateSchema = z.object({
    id: identifier,
    namespace: z.string().max(MAX_ID).optional(),
    name: z.string().max(MAX_ID).optional(),
    phase: text.optional(),
    mounted: z.boolean().optional(),
    storageClass: text.optional(),
    requestedBytes: unsignedInteger.optional(),
    provisionedBytes: unsignedInteger.optional(),
    usage: ClaimUsageSchema.optional(),
})
export type ClaimState = z.infer<typeof ClaimStateSchema>

/** Payload of the `workloadDeep` section (medium tier): container exits, waiting reasons and claim usage. */
export const WorkloadDeepSectionSchema = z.object({
    ...sectionHeader,
    containers: z.array(ContainerStateSchema).max(WORKLOAD_DEEP_MAX_CONTAINERS).optional(),
    claims: z.array(ClaimStateSchema).max(WORKLOAD_DEEP_MAX_CLAIMS).optional(),
})
export type WorkloadDeepSection = z.infer<typeof WorkloadDeepSectionSchema>

/** What kind of object a cleanup candidate is. Only the first five are executable. */
export const CLEANUP_RESOURCE_KINDS = [
    'image',
    'danglingLayer',
    'volume',
    'buildCache',
    'stoppedContainer',
    'unusedClaim',
    'finishedPod',
    'systemLog',
] as const
export const CleanupResourceKindSchema = z.enum(CLEANUP_RESOURCE_KINDS)
export type CleanupResourceKind = z.infer<typeof CleanupResourceKindSchema>

/** One selectable object with its estimated reclaimable size. `instance` pins the runtime object. */
export const CleanupResourceSchema = z.object({
    id: identifier,
    kind: CleanupResourceKindSchema,
    engine: z.string().max(32).optional(),
    name: z.string().max(MAX_ID).optional(),
    instance: z.string().max(MAX_ID).optional(),
    estimatedBytes: unsignedInteger.optional(),
    inUse: z.boolean().optional(),
    executable: z.boolean().optional(),
})
export type CleanupResource = z.infer<typeof CleanupResourceSchema>

/** The totals of one kind, counted before the resource list is cut. */
export const CleanupKindSummarySchema = z.object({
    kind: CleanupResourceKindSchema,
    count: unsignedInteger,
    inUseCount: unsignedInteger.optional(),
    reclaimableBytes: unsignedInteger.optional(),
})

/** Payload of the `cleanupInventory` section (slow tier): what could be removed and how much it would free. */
export const CleanupInventorySectionSchema = z.object({
    ...sectionHeader,
    /** Whether the system log size could be read. The log is rotated only by its provider. */
    systemLog: WorkloadAccessSchema.optional(),
    summary: z.array(CleanupKindSummarySchema).max(CLEANUP_RESOURCE_KINDS.length).optional(),
    resources: z.array(CleanupResourceSchema).max(CLEANUP_INVENTORY_MAX_RESOURCES).optional(),
})
export type CleanupInventorySection = z.infer<typeof CleanupInventorySectionSchema>

/** How the running digest compares with the registry. `unknown` is never reported as current. */
export const IMAGE_FRESHNESS_STATES = ['current', 'outdated', 'unknown'] as const
export const ImageFreshnessStateSchema = z.enum(IMAGE_FRESHNESS_STATES).catch('unknown')

/** Why a registry digest is not known. */
export const IMAGE_FRESHNESS_REASONS = [
    'registryUnreachable',
    'authRequired',
    'notFound',
    'rateLimited',
    'unsupportedRegistry',
    'unexpectedResponse',
    'noRunningDigest',
    'notChecked',
] as const
export const ImageFreshnessReasonSchema = z.enum(IMAGE_FRESHNESS_REASONS).catch('notChecked')

/** The result for one image reference. */
export const ImageFreshnessImageSchema = z.object({
    reference: z.string().max(MAX_TEXT),
    state: ImageFreshnessStateSchema,
    reason: ImageFreshnessReasonSchema.optional(),
    runningDigests: z.array(z.string().max(MAX_TEXT)).max(32).optional(),
    registryDigest: z.string().max(MAX_TEXT).optional(),
    checkedAt: timestamp.optional(),
    workloads: unsignedInteger.optional(),
})
export type ImageFreshnessImage = z.infer<typeof ImageFreshnessImageSchema>

/**
 * Payload of the `imageFreshness` section (slow tier). The check is opt-in: `enabled: false` means no registry
 * was asked and `images` is empty. Anonymous, rare and cached.
 */
export const ImageFreshnessSectionSchema = z.object({
    version: z.number().int().min(1).optional(),
    enabled: z.boolean().optional(),
    intervalSeconds: z.number().int().min(1).max(31_536_000).optional(),
    complete: z.boolean().optional(),
    images: z.array(ImageFreshnessImageSchema).max(IMAGE_FRESHNESS_MAX_IMAGES).optional(),
})
export type ImageFreshnessSection = z.infer<typeof ImageFreshnessSectionSchema>

/** The tests of the benchmark. */
export const BENCHMARK_CASES = ['cpu', 'memory', 'disk'] as const
export const BenchmarkCaseSchema = z.enum(BENCHMARK_CASES)
export type BenchmarkCase = z.infer<typeof BenchmarkCaseSchema>

/** How a test ended. A skipped test says why and never carries metrics. */
export const BENCHMARK_CASE_STATUSES = ['ok', 'skipped', 'failed', 'cancelled'] as const
export const BenchmarkCaseStatusSchema = z.enum(BENCHMARK_CASE_STATUSES)

/** How a whole run ended. */
export const BENCHMARK_RUN_STATUSES = ['completed', 'cancelled', 'failed'] as const
export const BenchmarkRunStatusSchema = z.enum(BENCHMARK_RUN_STATUSES)
export type BenchmarkRunStatus = z.infer<typeof BenchmarkRunStatusSchema>

/** One measured value. Every metric is a throughput, so a larger value is faster. */
export const BenchmarkMetricSchema = z.object({
    name: z.string().min(1).max(64),
    value: z.number().min(0),
    unit: z.string().min(1).max(16),
})
export type BenchmarkMetric = z.infer<typeof BenchmarkMetricSchema>

/** How the disk test reached the device. When `directIo` is false, reads may have been served from memory. */
export const BenchmarkIoModeSchema = z.object({
    directIo: z.boolean(),
    method: z.string().min(1).max(32),
    fallbackReason: text.optional(),
})

/** The result of one test. */
export const BenchmarkCaseResultSchema = z.object({
    case: BenchmarkCaseSchema,
    status: BenchmarkCaseStatusSchema,
    reason: text.optional(),
    durationMs: unsignedInteger,
    metrics: z.array(BenchmarkMetricSchema).max(16).optional(),
    ioMode: BenchmarkIoModeSchema.optional(),
    checksum: z.string().max(64).optional(),
})
export type BenchmarkCaseResult = z.infer<typeof BenchmarkCaseResultSchema>

/** What a run did. Results are only comparable when the test version and these settings are equal. */
export const BenchmarkSettingsSchema = z.object({
    cases: z.array(BenchmarkCaseSchema).min(1).max(BENCHMARK_CASES.length),
    cpuIterations: unsignedInteger,
    threads: z.number().int().min(1).max(64),
    memoryBytes: unsignedInteger,
    diskBytes: unsignedInteger,
    blockBytes: unsignedInteger,
    randomReads: unsignedInteger,
})
export type BenchmarkSettings = z.infer<typeof BenchmarkSettingsSchema>

/** The result of one benchmark run. */
export const BenchmarkReportSchema = z.object({
    version: z.number().int().min(1),
    runId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    testVersion: z.string().min(1).max(16),
    status: BenchmarkRunStatusSchema,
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

/**
 * Whether two results measured the same thing: the same test version and the same settings. Only such results may
 * be compared. The agent additionally leaves out a disk test whose I/O mode differs between the runs.
 *
 * @param base The earlier result.
 * @param candidate The later result.
 * @returns `true` when the results are comparable.
 */
export function benchmarkResultsComparable(base: BenchmarkReport, candidate: BenchmarkReport): boolean {
    return (
        base.testVersion === candidate.testVersion &&
        JSON.stringify(base.settings) === JSON.stringify(candidate.settings)
    )
}

/** Payload of the `benchmark` section (slow tier): the last finished run, `null` until one finished. */
export const BenchmarkSectionSchema = z.object({
    version: z.number().int().min(1).optional(),
    lastResult: BenchmarkReportSchema.nullable().optional(),
})
export type BenchmarkSection = z.infer<typeof BenchmarkSectionSchema>

/** Where the connections of the traffic summary come from on one platform. */
export const TRAFFIC_METHODS = ['procNetTcp', 'netstat', 'lsof', 'extendedTcpTable', 'none'] as const
export const TrafficMethodSchema = z.enum(TRAFFIC_METHODS)
export type TrafficMethod = z.infer<typeof TrafficMethodSchema>

/**
 * Whether the connections of a workload can be told from the connections of its machine. `unsupported` means that the
 * platform keeps its workloads in another kernel or that its tables do not name them, so the summary only counts the
 * connections of the machine as unattributed.
 */
export const TRAFFIC_ATTRIBUTIONS = ['supported', 'unsupported'] as const
export const TrafficAttributionSchema = z.enum(TRAFFIC_ATTRIBUTIONS)
export type TrafficAttribution = z.infer<typeof TrafficAttributionSchema>

/**
 * How the established connections of one sample were counted. Every connection ends in exactly one of `attributed`
 * (an observed edge), `inbound` (the server end of a connection that is counted at its client), `internal` (loopback
 * or the workload to itself), `unattributed` (an end that no workload of the snapshot owns) and `ambiguous` (an end
 * that more than one workload could own, or a direction that cannot be told). `connections` is their sum.
 */
export const TrafficSummarySchema = z.object({
    method: TrafficMethodSchema,
    attribution: TrafficAttributionSchema,
    workloads: unsignedInteger,
    /** Workloads that were running but whose sockets could not be read. */
    unobserved: unsignedInteger,
    connections: unsignedInteger,
    attributed: unsignedInteger,
    inbound: unsignedInteger,
    internal: unsignedInteger,
    unattributed: unsignedInteger,
    ambiguous: unsignedInteger,
    /** `true` when a limit cut the read or the edge list, so the counts are a lower bound. */
    truncated: z.boolean(),
})
export type TrafficSummary = z.infer<typeof TrafficSummarySchema>

/**
 * An edge of the `serviceMap` section. An `observed` edge counts the established TCP connections it was seen with in
 * `connections`. It never carries `bytes`, `requests` or `errors`: no counter that belongs to one connection and can be
 * attributed to a workload without privileges exists.
 */
export const WorkloadServiceMapEdgeSchema = ServiceMapEdgeSchema.extend({
    connections: unsignedInteger.optional().catch(undefined),
})
export type WorkloadServiceMapEdge = z.infer<typeof WorkloadServiceMapEdgeSchema>

/**
 * The `serviceMap` section with the fields of the optional traffic summary. `trafficAccess` is `unsupported` while the
 * capability is not granted or the platform has no source, `trafficWindow` is the moment range the connections were
 * read in and `traffic` says how many of them could be attributed.
 */
export const WorkloadServiceMapSectionSchema = ServiceMapSectionSchema.extend({
    trafficAccess: WorkloadAccessSchema.optional().catch(undefined),
    traffic: TrafficSummarySchema.optional().catch(undefined),
})
export type WorkloadServiceMapSection = z.infer<typeof WorkloadServiceMapSectionSchema>

/**
 * The typed workload sections with their metadata fields. `serviceMap` and `workloadInventory` are read by the
 * server through the schemas of `monitor-service-map.ts` and `monitor-drift.ts`, which the agent payload follows,
 * so they are listed here as they are, `serviceMap` with the optional fields of the traffic summary, and must stay
 * out of `SAMPLE_SECTION_SCHEMAS`, because their sinks already validate them. The other entries become typed in `MonitorSample` with one line each in `sample-sections.ts`, which
 * also changes the generated API files.
 */
export const WORKLOAD_SECTION_SCHEMAS = {
    workloadDeep: withSectionMeta(WorkloadDeepSectionSchema),
    serviceMap: WorkloadServiceMapSectionSchema,
    cleanupInventory: withSectionMeta(CleanupInventorySectionSchema),
    workloadInventory: WorkloadInventorySectionSchema,
    imageFreshness: withSectionMeta(ImageFreshnessSectionSchema),
    benchmark: withSectionMeta(BenchmarkSectionSchema),
} as const

export type WorkloadSectionName = keyof typeof WORKLOAD_SECTION_SCHEMAS
