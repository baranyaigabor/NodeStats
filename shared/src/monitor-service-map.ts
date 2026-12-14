import { z } from 'zod'
import { SectionStatusSchema, withSectionMeta } from './monitor-sections.js'

/** Kinds of edges. `configured` comes from the topology, `observed` only from a measured traffic source. */
export const SERVICE_MAP_EDGE_TYPES = ['configured', 'observed'] as const

/** What the server knows about the access of the latest delivery. `none` means that no delivery arrived yet. */
export const SERVICE_MAP_STATES = ['ok', 'stale', 'unknown', 'denied', 'unsupported', 'none'] as const

/** Most nodes and edges one graph holds. */
export const SERVICE_MAP_MAX_NODES = 1500
export const SERVICE_MAP_MAX_EDGES = 4000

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

/** One edge of the graph. Traffic and error counts exist only when a measured source reported them. */
export const ServiceMapEdgeSchema = z.object({
    from: text(512),
    to: text(512),
    type: ServiceMapEdgeTypeSchema,
    protocol: lenient(text(16)),
    port: lenient(z.number().int().min(0).max(65535)),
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
 * engine could not be read or a list was cut, and such a graph is partial as well.
 */
export const ServiceMapSectionSchema = withSectionMeta(
    z.object({
        complete: lenient(z.boolean()),
        engines: lenient(z.array(ServiceMapEngineSchema).max(16)),
        nodes: z.array(z.unknown()).max(SERVICE_MAP_MAX_NODES).optional(),
        edges: z.array(z.unknown()).max(SERVICE_MAP_MAX_EDGES).optional(),
        trafficWindow: lenient(ServiceMapTrafficWindowSchema),
    }),
)
export type ServiceMapSection = z.infer<typeof ServiceMapSectionSchema>

/** The stored graph. */
export const ServiceMapGraphSchema = z.object({
    nodes: z.array(ServiceMapNodeSchema),
    edges: z.array(ServiceMapEdgeSchema),
    trafficWindow: ServiceMapTrafficWindowSchema.nullable(),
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
 * an empty one.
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

/** One stored earlier topology without its graph. */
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

/** An edge as the comparison lists it, without traffic counts. */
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
