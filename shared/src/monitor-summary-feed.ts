import { z } from 'zod'
import { MonitorNodeSchema, nodeOnlineTimeoutMs } from './monitor.js'

/** Schema version carried by every frame of the summary feed. */
export const SUMMARY_FEED_VERSION = 1

/** Upper bound of nodes and alerts one frame may carry. */
export const SUMMARY_FEED_MAX_NODES = 500
export const SUMMARY_FEED_MAX_ALERTS = 200

/** Metric groups a subscriber can select. Unselected groups are left out of every node. */
export const summaryFeedMetrics = [
    'cpu',
    'gpu',
    'memory',
    'network',
    'power',
    'temperature',
    'storage',
    'system',
] as const
export type SummaryFeedMetric = (typeof summaryFeedMetrics)[number]

const utilizationGroups = ['cpu', 'gpu', 'memory'] as const
const readingGroups = {
    network: ['network', 'upload', 'download'],
    power: ['power'],
    temperature: ['temperature'],
    storage: ['storage'],
    system: ['system'],
} as const

export const summaryFeedStateSchema = z.enum(['live', 'offline', 'paired'])
export type SummaryFeedState = z.infer<typeof summaryFeedStateSchema>

/** One node of the feed: the summary of `/monitor/tree?summary=1` plus the state the server derived from `lastSeen`. */
export const summaryFeedNodeSchema = MonitorNodeSchema.extend({ state: summaryFeedStateSchema })
export type SummaryFeedNode = z.infer<typeof summaryFeedNodeSchema>

/** One incident that is firing right now. `nodeId` is empty for account wide rules such as Prometheus alerts. */
export const summaryFeedAlertSchema = z.object({ nodeId: z.uuid().nullable(), rule: z.string().min(1).max(160) })
export type SummaryFeedAlert = z.infer<typeof summaryFeedAlertSchema>

const timestamp = z.iso.datetime({ offset: true })
const frameBase = { v: z.literal(SUMMARY_FEED_VERSION), at: timestamp }

/** First frame of every connection. It replaces everything the client knew and starts the sequence at zero. */
export const summaryFeedSnapshotSchema = z.object({
    ...frameBase,
    type: z.literal('snapshot'),
    seq: z.literal(0),
    nodes: z.array(summaryFeedNodeSchema).max(SUMMARY_FEED_MAX_NODES),
    alerts: z.array(summaryFeedAlertSchema).max(SUMMARY_FEED_MAX_ALERTS),
})
export type SummaryFeedSnapshot = z.infer<typeof summaryFeedSnapshotSchema>

/**
 * Versioned change. `nodes` are the nodes that changed (complete entries), `removed` the ids that are gone and
 * `alerts` the complete list of firing alerts, present only when it changed.
 */
export const summaryFeedChangeSchema = z.object({
    ...frameBase,
    type: z.literal('change'),
    seq: z.number().int().min(1),
    nodes: z.array(summaryFeedNodeSchema).max(SUMMARY_FEED_MAX_NODES).optional(),
    removed: z.array(z.uuid()).max(SUMMARY_FEED_MAX_NODES).optional(),
    alerts: z.array(summaryFeedAlertSchema).max(SUMMARY_FEED_MAX_ALERTS).optional(),
})
export type SummaryFeedChange = z.infer<typeof summaryFeedChangeSchema>

export const summaryFeedEndReasons = ['expired', 'lifetime', 'shutdown', 'overflow', 'unavailable'] as const

/** Last frame before the server closes the stream. The client reconnects at once and receives a fresh snapshot. */
export const summaryFeedEndSchema = z.object({
    ...frameBase,
    type: z.literal('end'),
    reason: z.enum(summaryFeedEndReasons),
})
export type SummaryFeedEnd = z.infer<typeof summaryFeedEndSchema>

export const summaryFeedEventSchema = z.discriminatedUnion('type', [
    summaryFeedSnapshotSchema,
    summaryFeedChangeSchema,
    summaryFeedEndSchema,
])
export type SummaryFeedEvent = z.infer<typeof summaryFeedEventSchema>

const listFlag = z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true')

/** Query of `GET /monitor/summary-feed`. */
export const summaryFeedQuerySchema = z.object({
    metrics: z
        .string()
        .max(200)
        .optional()
        .transform((value) => (value === undefined || value === '' ? [...summaryFeedMetrics] : value.split(',')))
        .pipe(z.array(z.enum(summaryFeedMetrics)).min(1).max(summaryFeedMetrics.length)),
    workloads: listFlag,
})

/** What one subscriber asked for. */
export type SummaryFeedSelection = { metrics: readonly SummaryFeedMetric[]; workloads: boolean }

/**
 * Derives the state of a node from its last report with the rule the dashboard uses.
 *
 * @param node Last report and refresh interval of the node.
 * @param now Epoch milliseconds.
 * @returns `paired` for a node that never reported, `live` while reports keep arriving and `offline` after that.
 */
export function summaryFeedNodeState(
    node: { lastSeen: string | null; refreshIntervalMs?: number | null },
    now: number,
): SummaryFeedState {
    if (!node.lastSeen) return 'paired'
    const age = now - Date.parse(node.lastSeen)
    return age < nodeOnlineTimeoutMs(node.refreshIntervalMs) ? 'live' : 'offline'
}

/**
 * Removes the groups a subscriber did not select. Identity, state, timestamps and capabilities always stay.
 *
 * @param node Complete feed node.
 * @param selection Selected metric groups and whether workloads are wanted.
 * @returns The node without the unselected readings and workloads.
 */
export function projectSummaryNode(node: SummaryFeedNode, selection: SummaryFeedSelection): SummaryFeedNode {
    const wanted = new Set<SummaryFeedMetric>(selection.metrics)
    const { utilization, readings, workloads, ...rest } = node
    const projected: SummaryFeedNode = { ...rest }
    if (utilization && utilizationGroups.some((group) => wanted.has(group))) {
        projected.utilization = {
            cpu: wanted.has('cpu') ? utilization.cpu : null,
            gpu: wanted.has('gpu') ? utilization.gpu : null,
            memory: wanted.has('memory') ? utilization.memory : null,
        }
    }
    const keptReadings = readings && keepReadings(readings, wanted)
    if (keptReadings) projected.readings = keptReadings
    if (workloads && selection.workloads) projected.workloads = workloads
    return projected
}

function keepReadings(
    readings: NonNullable<SummaryFeedNode['readings']>,
    wanted: ReadonlySet<SummaryFeedMetric>,
): SummaryFeedNode['readings'] | undefined {
    const keys = Object.entries(readingGroups).flatMap(([group, members]) =>
        wanted.has(group as SummaryFeedMetric) ? members : [],
    )
    if (keys.length === 0) return undefined
    const kept = Object.fromEntries(
        Object.entries(readings).filter(([key]) => (keys as readonly string[]).includes(key)),
    )
    return kept as SummaryFeedNode['readings']
}

/** The state a client rebuilds from the feed. */
export type SummaryFeedMirror = {
    seq: number
    nodes: ReadonlyMap<string, SummaryFeedNode>
    alerts: readonly SummaryFeedAlert[]
}

export type SummaryFeedApplyResult =
    | { status: 'applied'; mirror: SummaryFeedMirror }
    | { status: 'ended'; reason: SummaryFeedEnd['reason'] }
    | { status: 'resync'; reason: 'gap' | 'no-snapshot' }

/**
 * Applies one frame to the state of the client. A snapshot replaces everything and resets the sequence. A change
 * must carry the next sequence number, any other number means a frame was lost and the client has to reconnect.
 *
 * @param mirror Current state, or `null` before the first snapshot of the connection.
 * @param event Parsed frame.
 * @returns The new state, the end of the stream or the request to reconnect.
 */
export function applySummaryFeedEvent(
    mirror: SummaryFeedMirror | null,
    event: SummaryFeedEvent,
): SummaryFeedApplyResult {
    switch (event.type) {
        case 'snapshot':
            return {
                status: 'applied',
                mirror: { seq: 0, nodes: new Map(event.nodes.map((node) => [node.id, node])), alerts: event.alerts },
            }
        case 'change': {
            if (!mirror) return { status: 'resync', reason: 'no-snapshot' }
            if (event.seq !== mirror.seq + 1) return { status: 'resync', reason: 'gap' }
            const nodes = new Map(mirror.nodes)
            for (const id of event.removed ?? []) nodes.delete(id)
            for (const node of event.nodes ?? []) nodes.set(node.id, node)
            return { status: 'applied', mirror: { seq: event.seq, nodes, alerts: event.alerts ?? mirror.alerts } }
        }
        case 'end':
            return { status: 'ended', reason: event.reason }
        default: {
            const unreachable: never = event
            return unreachable
        }
    }
}
