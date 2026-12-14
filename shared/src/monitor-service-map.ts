import { z } from 'zod'
import { SectionStatusSchema, withSectionMeta } from './monitor-sections.js'

/** Kinds of edges. `configured` comes from the topology, `observed` only from a measured traffic source. */
export const SERVICE_MAP_EDGE_TYPES = ['configured', 'observed'] as const

/** What the server knows about the access of the latest delivery. `none` means that no delivery arrived yet. */
export const SERVICE_MAP_STATES = ['ok', 'stale', 'unknown', 'denied', 'unsupported', 'none'] as const

/** Most nodes and edges one graph holds. */
export const SERVICE_MAP_MAX_NODES = 1500
export const SERVICE_MAP_MAX_EDGES = 4000

/** Most `observed` edges one graph keeps. The ones with the most connections come first. */
export const SERVICE_MAP_MAX_OBSERVED_EDGES = 300

/** Earlier topologies kept per node. */
export const SERVICE_MAP_MAX_SNAPSHOTS = 20

/** Days an earlier topology is kept. */
export const SERVICE_MAP_SNAPSHOT_DAYS = 30

/** Age in seconds after which the latest delivery counts as stale. */
export const SERVICE_MAP_STALE_AFTER_SECONDS = 3600

export const ServiceMapEdgeTypeSchema = z.enum(SERVICE_MAP_EDGE_TYPES)
export const ServiceMapStateSchema = z.enum(SERVICE_MAP_STATES)
export type ServiceMapEdgeType = z.infer<typeof ServiceMapEdgeTypeSchema>
export type ServiceMapState = z.infer<typeof ServiceMapStateSchema>

const lenient = <Schema extends z.ZodType>(schema: Schema) => schema.optional().catch(undefined)
const text = (max: number) => z.string().trim().min(1).max(max)
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const timestamp = z.iso.datetime({ offset: true })

/** Whether the connections of a node could be read. `unsupported` is a final answer, `denied` and `unknown` are not. */
export const SERVICE_MAP_ACCESS_STATES = ['available', 'unavailable', 'denied', 'unsupported', 'unknown'] as const
export const ServiceMapAccessSchema = z.enum(SERVICE_MAP_ACCESS_STATES).catch('unknown')
export type ServiceMapAccess = z.infer<typeof ServiceMapAccessSchema>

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
    workloads: count,
    /** Workloads that were running but whose sockets could not be read. */
    unobserved: count,
    connections: count,
    attributed: count,
    inbound: count,
    internal: count,
    unattributed: count,
    ambiguous: count,
    /** `true` when a limit cut the read or the edge list, so the counts are a lower bound. */
    truncated: z.boolean(),
})
export type TrafficSummary = z.infer<typeof TrafficSummarySchema>

/** An address of a node inside one network. The same address in two networks belongs to two different things. */
export const ServiceMapAddressSchema = z.object({ network: text(128), address: text(64) })

/**
 * One node of the graph. The id is stable: `engine/cluster/namespace/object`, never a container id, so a restarted pod
 * stays the same logical node and only its instance list changes.
 */
export const ServiceMapNodeSchema = z.object({
    id: text(512),
    kind: lenient(text(32)),
    name: lenient(text(256)),
    engine: lenient(text(32)),
    cluster: lenient(text(128)),
    namespace: lenient(text(128)),
    instances: lenient(z.array(text(128)).max(256)),
    addresses: lenient(z.array(ServiceMapAddressSchema).max(64)),
})
export type ServiceMapNode = z.infer<typeof ServiceMapNodeSchema>

/**
 * One edge of the graph. A `configured` edge comes from the topology and names its `relation`. An `observed` edge was
 * seen in the established TCP connections of one sample: it names `protocol` and `port` and counts them in
 * `connections`. It never carries `bytes`, `requests` or `errors`, because no counter that belongs to one connection and
 * can be attributed to a workload without privileges exists. Those counts exist only when a measured source reported them.
 */
export const ServiceMapEdgeSchema = z.object({
    from: text(512),
    to: text(512),
    type: ServiceMapEdgeTypeSchema,
    relation: lenient(text(32)),
    protocol: lenient(text(16)),
    port: lenient(z.number().int().min(0).max(65535)),
    connections: lenient(count),
    requests: lenient(count),
    errors: lenient(count),
    bytes: lenient(count),
})
export type ServiceMapEdge = z.infer<typeof ServiceMapEdgeSchema>

/** Access to one engine of the node. An engine that is not `ok` contributes no nodes and never means an empty map. */
export const ServiceMapEngineSchema = z.object({
    engine: text(32),
    cluster: lenient(text(128)),
    status: SectionStatusSchema.optional().catch('unknown'),
})
export type ServiceMapEngine = z.infer<typeof ServiceMapEngineSchema>

/** Interval of the measured traffic of the observed edges. */
export const ServiceMapTrafficWindowSchema = z.object({ from: timestamp, to: timestamp })
export type ServiceMapTrafficWindow = z.infer<typeof ServiceMapTrafficWindowSchema>

/**
 * The `serviceMap` section: a timestamped graph. Nodes and edges are validated one by one with their own schemas, and an
 * entry that fails marks the graph partial instead of dropping the section. The agent sets `complete` to `false` when an
 * engine could not be read or a list was cut, and such a graph is partial as well. `trafficAccess` is `unsupported`
 * while the optional `trafficSummary` capability is not granted or the platform has no source, `trafficWindow` is the
 * moment range the connections of the observed edges were read in and `traffic` says how many of them were attributed.
 */
export const ServiceMapSectionSchema = withSectionMeta(
    z.object({
        complete: lenient(z.boolean()),
        engines: lenient(z.array(ServiceMapEngineSchema).max(16)),
        nodes: z.array(z.unknown()).max(SERVICE_MAP_MAX_NODES).optional(),
        edges: z.array(z.unknown()).max(SERVICE_MAP_MAX_EDGES).optional(),
        trafficAccess: lenient(ServiceMapAccessSchema),
        trafficWindow: lenient(ServiceMapTrafficWindowSchema),
        traffic: lenient(TrafficSummarySchema),
    }),
)
export type ServiceMapSection = z.infer<typeof ServiceMapSectionSchema>

/**
 * The stored graph. `trafficAccess`, `trafficWindow` and `traffic` describe the observed edges of this very graph and
 * are `null` while the agent did not report them, which a graph stored before the traffic summary also reads as.
 */
export const ServiceMapGraphSchema = z.object({
    nodes: z.array(ServiceMapNodeSchema),
    edges: z.array(ServiceMapEdgeSchema),
    trafficAccess: ServiceMapAccessSchema.nullable().default(null),
    trafficWindow: ServiceMapTrafficWindowSchema.nullable(),
    traffic: TrafficSummarySchema.nullable().default(null),
})
export type ServiceMapGraph = z.infer<typeof ServiceMapGraphSchema>

/** Age and freshness of the latest delivery. */
export const ServiceMapFreshnessSchema = z.object({
    collectedAt: timestamp.nullable(),
    receivedAt: timestamp,
    ageSeconds: z.number().int().nonnegative(),
    stale: z.boolean(),
})
export type ServiceMapFreshness = z.infer<typeof ServiceMapFreshnessSchema>

/**
 * The latest service map of a node. `graph` is the last known topology. It is only current when `state` is `ok`, the
 * delivery is not stale and the access of every engine was granted, so a client never shows a missing or denied map as
 * an empty one. `graph.edges` holds the configured edges of the topology and the observed edges of the latest traffic
 * sample, told apart by `type`. The observed edges and the `external` nodes they lead to are not stored in an earlier
 * topology and are not compared. `graph.trafficAccess` explains an absence of observed edges: only `available` means
 * that none were seen.
 */
export const NodeServiceMapSchema = z.object({
    state: ServiceMapStateSchema,
    partial: z.boolean(),
    snapshotId: z.string().nullable(),
    freshness: ServiceMapFreshnessSchema.nullable(),
    engines: z.array(ServiceMapEngineSchema),
    graph: ServiceMapGraphSchema.nullable(),
})
export type NodeServiceMap = z.infer<typeof NodeServiceMapSchema>

/** One stored earlier topology without its graph. The counts cover its configured nodes and edges only. */
export const ServiceMapSnapshotSummarySchema = z.object({
    id: z.string(),
    collectedAt: timestamp.nullable(),
    receivedAt: timestamp,
    nodeCount: z.number().int().nonnegative(),
    edgeCount: z.number().int().nonnegative(),
    partial: z.boolean(),
})
export type ServiceMapSnapshotSummary = z.infer<typeof ServiceMapSnapshotSummarySchema>

export const ServiceMapSnapshotListSchema = z.object({ snapshots: z.array(ServiceMapSnapshotSummarySchema) })
export type ServiceMapSnapshotList = z.infer<typeof ServiceMapSnapshotListSchema>

/** Query of the comparison: the id of the earlier snapshot. Without it the newest earlier topology is used. */
export const ServiceMapCompareQuerySchema = z.object({
    base: z
        .string()
        .regex(/^\d{1,18}$/)
        .optional(),
})
export type ServiceMapCompareQuery = z.infer<typeof ServiceMapCompareQuerySchema>

/** An edge as the comparison lists it, without traffic counts. The comparison lists configured edges only. */
export const ServiceMapEdgeRefSchema = z.object({
    from: z.string(),
    to: z.string(),
    type: ServiceMapEdgeTypeSchema,
    protocol: z.string().nullable(),
    port: z.number().int().nullable(),
})
export type ServiceMapEdgeRef = z.infer<typeof ServiceMapEdgeRefSchema>

/** A node whose attributes or instances differ between two topologies. */
export const ServiceMapNodeChangeSchema = z.object({
    id: z.string(),
    name: z.string().nullable(),
    instancesChanged: z.boolean(),
    attributesChanged: z.boolean(),
})
export type ServiceMapNodeChange = z.infer<typeof ServiceMapNodeChangeSchema>

/** What differs between an earlier topology and the latest one. Engines that were not readable in both are skipped. */
export const ServiceMapComparisonSchema = z.object({
    base: ServiceMapSnapshotSummarySchema,
    current: ServiceMapSnapshotSummarySchema,
    skippedEngines: z.array(z.string()),
    nodes: z.object({
        added: z.array(ServiceMapNodeSchema),
        removed: z.array(ServiceMapNodeSchema),
        changed: z.array(ServiceMapNodeChangeSchema),
    }),
    edges: z.object({
        added: z.array(ServiceMapEdgeRefSchema),
        removed: z.array(ServiceMapEdgeRefSchema),
    }),
})
export type ServiceMapComparison = z.infer<typeof ServiceMapComparisonSchema>
