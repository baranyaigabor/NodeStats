import { z } from 'zod'
import { WorkloadInventorySectionSchema } from '../monitor-drift.js'
import { withSectionMeta } from '../monitor-sections.js'
import {
    SERVICE_MAP_ACCESS_STATES,
    ServiceMapEdgeSchema,
    ServiceMapSectionSchema,
    type ServiceMapEdge,
    type ServiceMapSection,
} from '../monitor-service-map.js'
import {
    BenchmarkLiveSchema,
    BenchmarkModeSchema,
    BenchmarkStabilityReportSchema,
    BenchmarkStressReportSchema,
    BenchmarkWorkloadSchema,
    BENCHMARK_WORKLOADS,
} from './benchmark-load.js'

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
export const WORKLOAD_ACCESS_STATES = SERVICE_MAP_ACCESS_STATES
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

/** Most containers listed in `usedBy` of one object. */
export const CLEANUP_FACTS_MAX_USERS = 8
/** Most entries in `projects` and `repositories` of the section. */
export const CLEANUP_FACTS_MAX_GROUPS = 100

const factText = (max: number) => z.string().max(max).optional().catch(undefined)
const factCount = z.number().int().min(0).optional().catch(undefined)
const factTime = z.iso.datetime({ offset: true }).optional().catch(undefined)

/**
 * What the agent knows about one inventory object beyond its size and use (section version 2). Every field is optional and a
 * field that does not parse is dropped, so a missing fact reads as unknown. Facts only feed the risk assessment
 * (`shared/src/cleanup-assessment.ts`); they never decide what is removed and are not part of the inventory revision.
 */
export const CleanupResourceFactsSchema = z.object({
    /** When the object was created. */
    createdAt: factTime,
    /** When a build last used the record (build cache only). */
    lastUsedAt: factTime,
    /** How often a build used the record (build cache only). */
    usageCount: factCount,
    /** Image repository and tag (images; the image of a stopped container). */
    repository: factText(300),
    tag: factText(200),
    /** Whether the image carries a registry digest, so it can be pulled again. */
    pullable: z.boolean().optional().catch(undefined),
    /** Compose project and service from the labels of the object or of its container. */
    composeProject: factText(200),
    composeService: factText(200),
    /** Inventory ids of the containers that hold the object (stopped ones included), at most `CLEANUP_FACTS_MAX_USERS`. */
    usedBy: z.array(z.string().max(820)).max(CLEANUP_FACTS_MAX_USERS).optional().catch(undefined),
    /** How many running containers hold the object. */
    usedByRunning: factCount,
    /** Stopped containers: the image reference it runs, restart policy, exit code, finish time and writable layer size. */
    image: factText(300),
    restartPolicy: factText(32),
    exitCode: z.number().int().optional().catch(undefined),
    finishedAt: factTime,
    writableBytes: factCount,
    /** Volumes: the driver, and whether the name is an anonymous 64 hex id. */
    driver: factText(64),
    anonymous: z.boolean().optional().catch(undefined),
    /** The label `nodestats.cleanup=keep` is set on the object. */
    keep: z.boolean().optional().catch(undefined),
})
export type CleanupResourceFacts = z.infer<typeof CleanupResourceFactsSchema>

/** A compose project and how many of its containers run or are stopped. */
export const CleanupProjectFactsSchema = z.object({
    name: z.string().min(1).max(200),
    running: unsignedInteger,
    stopped: unsignedInteger,
})
export type CleanupProjectFacts = z.infer<typeof CleanupProjectFactsSchema>

/** An image repository with the tags running containers use and its newest tag by creation time. */
export const CleanupRepositoryFactsSchema = z.object({
    name: z.string().min(1).max(300),
    runningTags: z.array(z.string().max(200)).max(32),
    newestTag: z.string().max(200).optional(),
})
export type CleanupRepositoryFacts = z.infer<typeof CleanupRepositoryFactsSchema>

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
    facts: CleanupResourceFactsSchema.optional().catch(undefined),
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
    /** Compose projects on the host (version 2). */
    projects: z.array(CleanupProjectFactsSchema).max(CLEANUP_FACTS_MAX_GROUPS).optional().catch(undefined),
    /** Image repositories on the host (version 2). */
    repositories: z.array(CleanupRepositoryFactsSchema).max(CLEANUP_FACTS_MAX_GROUPS).optional().catch(undefined),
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

/**
 * What a run did. Results are only comparable when the test version and these settings are equal. The load
 * settings (`mode`, `durationSeconds`, `workloads`, `verifyResults`, `allowOnBattery`) exist only in the stress and
 * stability modes, so a standard report keeps the shape it always had.
 */
export const BenchmarkSettingsSchema = z.object({
    mode: BenchmarkModeSchema.optional(),
    cases: z.array(BenchmarkCaseSchema).min(1).max(BENCHMARK_CASES.length),
    cpuIterations: unsignedInteger,
    threads: z.number().int().min(1).max(64),
    memoryBytes: unsignedInteger,
    diskBytes: unsignedInteger,
    blockBytes: unsignedInteger,
    randomReads: unsignedInteger,
    durationSeconds: unsignedInteger.optional(),
    workloads: z.array(BenchmarkWorkloadSchema).max(BENCHMARK_WORKLOADS.length).optional(),
    verifyResults: z.boolean().optional(),
    allowOnBattery: z.boolean().optional(),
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
    stress: BenchmarkStressReportSchema.optional(),
    stability: BenchmarkStabilityReportSchema.optional(),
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

/**
 * Payload of the `benchmark` section (medium tier): the last finished run, `null` until one finished, and `live`
 * while a stress test is measuring. A `live` field this reader does not understand reads as absent, so it never
 * hides the last result.
 */
export const BenchmarkSectionSchema = z.object({
    version: z.number().int().min(1).optional(),
    lastResult: BenchmarkReportSchema.nullable().optional(),
    live: BenchmarkLiveSchema.optional().catch(undefined),
})
export type BenchmarkSection = z.infer<typeof BenchmarkSectionSchema>

/** The edge of the `serviceMap` section. The observed edge fields live in `monitor-service-map.ts`, which the server reads it with. */
export const WorkloadServiceMapEdgeSchema = ServiceMapEdgeSchema
export type WorkloadServiceMapEdge = ServiceMapEdge

/** The `serviceMap` section with the optional fields of the traffic summary, as `monitor-service-map.ts` defines it. */
export const WorkloadServiceMapSectionSchema = ServiceMapSectionSchema
export type WorkloadServiceMapSection = ServiceMapSection

/**
 * The typed workload sections with their metadata fields. `serviceMap` and `workloadInventory` are read by the
 * server through the schemas of `monitor-service-map.ts` and `monitor-drift.ts`, which the agent payload follows,
 * so they are listed here as they are, `serviceMap` with the optional fields of the traffic summary, and must stay
 * out of `SAMPLE_SECTION_SCHEMAS`, because their sinks already validate them. The other four entries are registered
 * in `sample-sections.ts`, so they are typed in `MonitorSample` and in the generated API files.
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
