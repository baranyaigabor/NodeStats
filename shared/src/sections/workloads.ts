import { z } from 'zod'
import { withSectionMeta } from '../monitor-sections.js'

/** Wire version of every payload of the workload sections. A new vocabulary value is announced by a new version. */
export const WORKLOAD_SECTION_VERSION = 1

/** Most container records of one `workloadDeep` report. The ones that need attention come first. */
export const WORKLOAD_DEEP_MAX_CONTAINERS = 200

/** Most claim records of one `workloadDeep` report. */
export const WORKLOAD_DEEP_MAX_CLAIMS = 60

/** Most nodes of one `serviceMap` report. */
export const SERVICE_MAP_MAX_NODES = 400

/** Most edges of one `serviceMap` report. */
export const SERVICE_MAP_MAX_EDGES = 1000

/** Most resources one `cleanupInventory` report lists. The summary always covers every candidate. */
export const CLEANUP_INVENTORY_MAX_RESOURCES = 300

/** Most workloads of one `workloadInventory` report. */
export const WORKLOAD_INVENTORY_MAX_WORKLOADS = 400

/** Most images of one `imageFreshness` report. */
export const IMAGE_FRESHNESS_MAX_IMAGES = 100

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

/** What a node of the service map stands for. */
export const SERVICE_MAP_NODE_KINDS = ['network', 'container', 'service', 'pod'] as const
export const ServiceMapNodeKindSchema = z.enum(SERVICE_MAP_NODE_KINDS)

/** A logical node. Its `id` outlives the runtime object, `instance` identifies the current one. */
export const ServiceMapNodeSchema = z.object({
    id: identifier,
    kind: ServiceMapNodeKindSchema,
    engine: z.string().max(32).optional(),
    cluster: z.string().max(MAX_ID).optional(),
    namespace: z.string().max(MAX_ID).optional(),
    name: z.string().max(MAX_ID).optional(),
    instance: z.string().max(MAX_ID).optional(),
    state: text.optional(),
    driver: text.optional(),
    subnets: z.array(z.string().max(64)).max(16).optional(),
    serviceType: text.optional(),
    unresolvedEndpoints: unsignedInteger.optional(),
})
export type ServiceMapNode = z.infer<typeof ServiceMapNodeSchema>

/** A container is attached to a network (`member`) or a Service routes to a Pod (`serves`). */
export const SERVICE_MAP_RELATIONS = ['member', 'serves'] as const
export const ServiceMapRelationSchema = z.enum(SERVICE_MAP_RELATIONS)

/** A port a Service routes to. */
export const ServiceMapPortSchema = z.object({
    port: z.number().int().min(0).max(65_535),
    name: text.optional(),
    protocol: text.optional(),
})

/**
 * A connection between two nodes. `configured` edges come from what the engine declares. An edge never
 * carries traffic or error counters, because none is measured. An address is a property, never an identity.
 */
export const ServiceMapEdgeSchema = z.object({
    id: identifier,
    source: identifier,
    target: identifier,
    kind: z.literal('configured'),
    relation: ServiceMapRelationSchema,
    address: text.optional(),
    ports: z.array(ServiceMapPortSchema).max(64).optional(),
    ready: z.boolean().optional(),
})
export type ServiceMapEdge = z.infer<typeof ServiceMapEdgeSchema>

/** Payload of the `serviceMap` section (slow tier): the configured graph of networks, services and workloads. */
export const ServiceMapSectionSchema = z.object({
    ...sectionHeader,
    /** Whether observed traffic is available. It is `unsupported` until an attributable measurement exists. */
    trafficAccess: WorkloadAccessSchema.optional(),
    nodes: z.array(ServiceMapNodeSchema).max(SERVICE_MAP_MAX_NODES).optional(),
    edges: z.array(ServiceMapEdgeSchema).max(SERVICE_MAP_MAX_EDGES).optional(),
})
export type ServiceMapSection = z.infer<typeof ServiceMapSectionSchema>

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

/** What kind of workload runs the images. */
export const WORKLOAD_INVENTORY_KINDS = ['deployment', 'statefulSet', 'daemonSet', 'container'] as const
export const WorkloadInventoryKindSchema = z.enum(WORKLOAD_INVENTORY_KINDS)

/** One image a workload runs. Empty `knownDigests` means not known, never none. */
export const WorkloadImageSchema = z.object({
    container: z.string().max(MAX_ID).optional(),
    reference: z.string().max(MAX_TEXT).optional(),
    repository: z.string().max(MAX_TEXT).optional(),
    tag: z.string().max(MAX_TEXT).optional(),
    digest: z.string().max(MAX_TEXT).optional(),
    knownDigests: z.array(z.string().max(MAX_TEXT)).max(32).optional(),
})

/** A workload with the images it runs. */
export const WorkloadInventoryRecordSchema = z.object({
    id: identifier,
    engine: z.string().max(32).optional(),
    kind: WorkloadInventoryKindSchema.optional(),
    namespace: z.string().max(MAX_ID).optional(),
    name: z.string().max(MAX_ID).optional(),
    images: z.array(WorkloadImageSchema).max(64).optional(),
})
export type WorkloadInventoryRecord = z.infer<typeof WorkloadInventoryRecordSchema>

/** Payload of the `workloadInventory` section (slow tier): which image every workload runs, in canonical order. */
export const WorkloadInventorySectionSchema = z.object({
    ...sectionHeader,
    workloads: z.array(WorkloadInventoryRecordSchema).max(WORKLOAD_INVENTORY_MAX_WORKLOADS).optional(),
})
export type WorkloadInventorySection = z.infer<typeof WorkloadInventorySectionSchema>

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

/**
 * The typed workload sections with their metadata fields. A package adds one line per entry to
 * `SAMPLE_SECTION_SCHEMAS` in `monitor-sections.ts` to type the section in `MonitorSample`.
 */
export const WORKLOAD_SECTION_SCHEMAS = {
    workloadDeep: withSectionMeta(WorkloadDeepSectionSchema),
    serviceMap: withSectionMeta(ServiceMapSectionSchema),
    cleanupInventory: withSectionMeta(CleanupInventorySectionSchema),
    workloadInventory: withSectionMeta(WorkloadInventorySectionSchema),
    imageFreshness: withSectionMeta(ImageFreshnessSectionSchema),
    benchmark: withSectionMeta(BenchmarkSectionSchema),
} as const

export type WorkloadSectionName = keyof typeof WORKLOAD_SECTION_SCHEMAS
