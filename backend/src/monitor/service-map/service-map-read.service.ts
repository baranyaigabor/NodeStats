import { Injectable, NotFoundException } from '@nestjs/common'
import {
    SERVICE_MAP_MAX_SNAPSHOTS,
    SERVICE_MAP_STALE_AFTER_SECONDS,
    ServiceMapEngineSchema,
    ServiceMapGraphSchema,
    ServiceMapStateSchema,
    type NodeServiceMap,
    type ServiceMapCompareQuery,
    type ServiceMapComparison,
    type ServiceMapEngine,
    type ServiceMapFreshness,
    type ServiceMapGraph,
    type ServiceMapSnapshotList,
    type ServiceMapSnapshotSummary,
    type ServiceMapState,
} from '@fullstack-starter/shared'
import { z } from 'zod'
import { DatabaseService } from '../../database/database.service.js'
import { toIso, toIsoOrNull } from '../event-support/iso.js'
import { requireOwnedNode } from '../event-support/owned-node.js'
import { topologyGraph } from './service-map-build.js'
import { compareGraphs } from './service-map-compare.js'

const MS_PER_SECOND = 1000
const EnginesSchema = z.array(ServiceMapEngineSchema)

type MapRecord = {
    state: string
    partial: boolean
    graph: unknown
    snapshot_id: string | null
    engines: unknown
    collected_at: Date | null
    received_at: Date
}

type SnapshotRecord = {
    id: string
    collected_at: Date | null
    received_at: Date
    node_count: number
    edge_count: number
    partial: boolean
    graph?: unknown
    engines?: unknown
}

const NO_MAP: NodeServiceMap = {
    state: 'none',
    partial: false,
    snapshotId: null,
    freshness: null,
    engines: [],
    graph: null,
}

function parseEngines(value: unknown): ServiceMapEngine[] {
    const parsed = EnginesSchema.safeParse(value)
    return parsed.success ? parsed.data : []
}

function parseGraph(value: unknown): ServiceMapGraph | null {
    const parsed = ServiceMapGraphSchema.safeParse(value)
    return parsed.success ? parsed.data : null
}

function toFreshness(record: MapRecord, now: Date): ServiceMapFreshness {
    const ageSeconds = Math.max(0, Math.floor((now.getTime() - record.received_at.getTime()) / MS_PER_SECOND))
    return {
        collectedAt: toIsoOrNull(record.collected_at),
        receivedAt: toIso(record.received_at),
        ageSeconds,
        stale: ageSeconds > SERVICE_MAP_STALE_AFTER_SECONDS,
    }
}

function toState(record: MapRecord, freshness: ServiceMapFreshness): ServiceMapState {
    const parsed = ServiceMapStateSchema.safeParse(record.state)
    const state = parsed.success ? parsed.data : 'unknown'
    return state === 'ok' && freshness.stale ? 'stale' : state
}

function toSnapshotSummary(record: SnapshotRecord): ServiceMapSnapshotSummary {
    return {
        id: record.id,
        collectedAt: toIsoOrNull(record.collected_at),
        receivedAt: toIso(record.received_at),
        nodeCount: record.node_count,
        edgeCount: record.edge_count,
        partial: record.partial,
    }
}

/** Reads the service map of a node. Every query is bound to the owner of the node. */
@Injectable()
export class ServiceMapReadService {
    constructor(private readonly database: DatabaseService) {}

    /**
     * Returns the latest service map of a node. A node that never delivered a map has the state `none`, and a map that
     * the agent could not read has the access state of the agent and the last known graph, never an empty graph.
     * @param userId Owner account.
     * @param nodeId Node id.
     * @param now Time of the request.
     * @throws NotFoundException When the node does not belong to the account.
     */
    async nodeMap(userId: string, nodeId: string, now: Date = new Date()): Promise<NodeServiceMap> {
        await requireOwnedNode(this.database.pool, userId, nodeId)
        const record = await this.loadLatest(nodeId)
        if (!record) return NO_MAP
        const freshness = toFreshness(record, now)
        return {
            state: toState(record, freshness),
            partial: record.partial,
            snapshotId: record.snapshot_id,
            freshness,
            engines: parseEngines(record.engines),
            graph: parseGraph(record.graph),
        }
    }

    /**
     * Lists the stored earlier topologies of a node, newest first.
     * @param userId Owner account.
     * @param nodeId Node id.
     * @throws NotFoundException When the node does not belong to the account.
     */
    async snapshots(userId: string, nodeId: string): Promise<ServiceMapSnapshotList> {
        await requireOwnedNode(this.database.pool, userId, nodeId)
        const { rows } = await this.database.pool.query<SnapshotRecord>(
            `SELECT id, collected_at, received_at, node_count, edge_count, partial
             FROM monitor_service_map_snapshot WHERE node_id = $1 ORDER BY id DESC LIMIT $2`,
            [nodeId, SERVICE_MAP_MAX_SNAPSHOTS],
        )
        return { snapshots: rows.map(toSnapshotSummary) }
    }

    /**
     * Compares an earlier topology with the topology of the latest service map. The observed edges and the traffic
     * summary of the latest map are measurements and are not compared.
     * @param userId Owner account.
     * @param nodeId Node id.
     * @param query The earlier snapshot. Without it the newest snapshot before the latest one is used.
     * @throws NotFoundException When the node, the latest map or the earlier snapshot does not exist for the account.
     */
    async compare(userId: string, nodeId: string, query: ServiceMapCompareQuery): Promise<ServiceMapComparison> {
        await requireOwnedNode(this.database.pool, userId, nodeId)
        const latest = await this.loadLatest(nodeId)
        const current = latest ? parseGraph(latest.graph) : null
        if (!latest || !current) throw new NotFoundException('The node has no service map yet')
        const base = await this.loadBase(nodeId, latest.snapshot_id, query.base)
        const baseGraph = parseGraph(base.graph)
        if (!baseGraph) throw new NotFoundException('The earlier topology is not readable')
        const topology = topologyGraph(current)
        const difference = compareGraphs(
            { graph: baseGraph, engines: parseEngines(base.engines) },
            { graph: current, engines: parseEngines(latest.engines) },
        )
        return {
            base: toSnapshotSummary(base),
            current: {
                id: latest.snapshot_id ?? '',
                collectedAt: toIsoOrNull(latest.collected_at),
                receivedAt: toIso(latest.received_at),
                nodeCount: topology.nodes.length,
                edgeCount: topology.edges.length,
                partial: latest.partial,
            },
            ...difference,
        }
    }

    private async loadLatest(nodeId: string): Promise<MapRecord | undefined> {
        const { rows } = await this.database.pool.query<MapRecord>(
            `SELECT state, partial, graph, snapshot_id, engines, collected_at, received_at
             FROM monitor_service_map WHERE node_id = $1`,
            [nodeId],
        )
        return rows[0]
    }

    private async loadBase(nodeId: string, latestId: string | null, requested: string | undefined) {
        const columns = 'id, collected_at, received_at, node_count, edge_count, partial, graph, engines'
        const { rows } =
            requested === undefined
                ? await this.database.pool.query<SnapshotRecord>(
                      `SELECT ${columns} FROM monitor_service_map_snapshot
                       WHERE node_id = $1 AND id < $2 ORDER BY id DESC LIMIT 1`,
                      [nodeId, latestId ?? '0'],
                  )
                : await this.database.pool.query<SnapshotRecord>(
                      `SELECT ${columns} FROM monitor_service_map_snapshot WHERE node_id = $1 AND id = $2`,
                      [nodeId, requested],
                  )
        const [base] = rows
        if (!base) throw new NotFoundException('No earlier service map topology to compare with')
        return base
    }
}
