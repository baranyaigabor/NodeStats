import { z } from 'zod'
import { withSectionMeta } from './monitor-sections.js'

/** Scopes of the drift log. Each scope has its own baseline: the host inventory and the workload inventory. */
export const DRIFT_SCOPES = ['host', 'workloads'] as const

/** Kinds of inventory facts. The category groups the events of one subject in the timeline. */
export const DRIFT_CATEGORIES = ['os', 'kernel', 'cpu', 'memory', 'disk', 'engine', 'kubernetes', 'docker'] as const

/** What happened to one fact between two complete states. */
export const DRIFT_CHANGES = ['changed', 'added', 'removed'] as const

/** Most facts one scope keeps. A snapshot that carries more is cut and counted as incomplete. */
export const DRIFT_MAX_FACTS = 1024

/** Longest stored value of one fact. */
export const DRIFT_VALUE_MAX_LENGTH = 512

/** Most events one account or node list returns. */
export const DRIFT_LIST_MAX = 500

/** Events returned when the caller sends no limit. */
export const DRIFT_LIST_DEFAULT = 200

/** Longest window in days a drift list accepts. */
export const DRIFT_MAX_RANGE_DAYS = 400

/** Window in days of a drift list without `from`. */
export const DRIFT_DEFAULT_RANGE_DAYS = 30

export const DriftScopeSchema = z.enum(DRIFT_SCOPES)
export const DriftCategorySchema = z.enum(DRIFT_CATEGORIES)
export const DriftChangeSchema = z.enum(DRIFT_CHANGES)
export type DriftScope = z.infer<typeof DriftScopeSchema>
export type DriftCategory = z.infer<typeof DriftCategorySchema>
export type DriftChange = z.infer<typeof DriftChangeSchema>

const lenient = <Schema extends z.ZodType>(schema: Schema) => schema.optional().catch(undefined)
const text = (max: number) => z.string().trim().min(1).max(max)
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const unavailableFields = lenient(z.array(text(64)).max(64))

/**
 * One physical disk of the inventory. The identifier is a hash of the serial or the WWN, never a device node. A disk
 * without an identifier cannot be followed and is skipped when the facts are listed.
 */
export const InventoryDiskSchema = z.object({
    id: lenient(text(128)),
    model: lenient(text(128)),
    sizeBytes: lenient(count),
})

/** One container engine and its version. The agent names the engine and says whether it saw the daemon or the client. */
export const InventoryEngineSchema = z.object({ name: text(32), version: lenient(text(64)) })

/**
 * Host inventory of the `inventory` section as the agent sends it (`docs/spec/sections/network.md`). Every field is
 * optional. `uncollected` names the fields that could not be collected this time, so a missing field of a partial
 * inventory never means that the thing was removed. A disk or an engine that does not fit its schema becomes `null`
 * instead of rejecting the whole section.
 */
export const InventorySectionSchema = withSectionMeta(
    z.object({
        inventoryVersion: lenient(z.number().int().min(1).max(1000)),
        complete: lenient(z.boolean()),
        uncollected: unavailableFields,
        os: lenient(
            z.object({
                name: lenient(text(128)),
                version: lenient(text(128)),
                kernel: lenient(text(128)),
                architecture: lenient(text(64)),
            }),
        ),
        cpu: lenient(
            z.object({ model: lenient(text(160)), logicalCount: lenient(count), physicalCount: lenient(count) }),
        ),
        memory: lenient(z.object({ totalBytes: lenient(count) })),
        disks: z.array(InventoryDiskSchema.nullable().catch(null)).max(256).optional(),
        containerEngines: z.array(InventoryEngineSchema.nullable().catch(null)).max(16).optional(),
    }),
)
export type InventorySection = z.infer<typeof InventorySectionSchema>

/** Longest workload or container name the agent sends (a Kubernetes object name), and most containers of one deployment. */
const WORKLOAD_NAME_MAX = 253
const WORKLOAD_CONTAINERS_MAX = 128

/** One container of a Kubernetes deployment or of a container engine with its image reference. */
export const WorkloadImageSchema = z.object({
    name: text(WORKLOAD_NAME_MAX),
    image: text(256),
    tag: lenient(text(128)),
    digest: lenient(text(160)),
})

/** One Kubernetes deployment with the images of its containers. */
export const WorkloadDeploymentSchema = z.object({
    cluster: lenient(text(128)),
    namespace: text(128),
    name: text(WORKLOAD_NAME_MAX),
    containers: z.array(WorkloadImageSchema).max(WORKLOAD_CONTAINERS_MAX),
})

/** One container of a local container engine. The name is the identity, the container id changes on recreate. */
export const WorkloadEngineContainerSchema = WorkloadImageSchema.extend({ engine: lenient(text(32)) })

/** Workload inventory of the `workloadInventory` section: deployment image tags and known digests. */
export const WorkloadInventorySectionSchema = withSectionMeta(
    z.object({
        complete: lenient(z.boolean()),
        unavailable: unavailableFields,
        deployments: z.array(WorkloadDeploymentSchema).max(512).optional(),
        containers: z.array(WorkloadEngineContainerSchema).max(512).optional(),
    }),
)
export type WorkloadInventorySection = z.infer<typeof WorkloadInventorySectionSchema>

const timestamp = z.iso.datetime({ offset: true })

/** One recorded change of an inventory fact. The old and new values are as the agent reported them. */
export const DriftEventSchema = z.object({
    id: z.string(),
    nodeId: z.uuid(),
    nodeName: z.string().optional(),
    scope: DriftScopeSchema,
    category: DriftCategorySchema,
    subject: z.string().nullable(),
    attribute: z.string(),
    change: DriftChangeSchema,
    oldValue: z.string().nullable(),
    newValue: z.string().nullable(),
    detectedAt: timestamp,
})
export type DriftEvent = z.infer<typeof DriftEventSchema>

/** State of the baseline of one scope. Without an established baseline a missing drift event means nothing. */
export const DriftBaselineSchema = z.object({
    scope: DriftScopeSchema,
    complete: z.boolean(),
    facts: z.number().int().nonnegative(),
    updatedAt: timestamp,
    completeAt: timestamp.nullable(),
})
export type DriftBaseline = z.infer<typeof DriftBaselineSchema>

/** Query of a drift list. The window is the last 30 days without `from`. */
export const DriftQuerySchema = z.object({
    from: timestamp.optional(),
    to: timestamp.optional(),
    limit: z.coerce.number().int().min(1).max(DRIFT_LIST_MAX).default(DRIFT_LIST_DEFAULT),
    scope: DriftScopeSchema.optional(),
})
export type DriftQuery = z.infer<typeof DriftQuerySchema>

/** Drift of one node, newest first. */
export const NodeDriftSchema = z.object({
    from: timestamp,
    to: timestamp,
    baselines: z.array(DriftBaselineSchema),
    events: z.array(DriftEventSchema),
    truncated: z.boolean(),
})
export type NodeDrift = z.infer<typeof NodeDriftSchema>

/** Drift of every node of the account, newest first. */
export const AccountDriftSchema = z.object({
    from: timestamp,
    to: timestamp,
    events: z.array(DriftEventSchema),
    truncated: z.boolean(),
})
export type AccountDrift = z.infer<typeof AccountDriftSchema>
