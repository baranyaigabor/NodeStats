import { Injectable } from '@nestjs/common'
import {
    SERVICE_MAP_MAX_SNAPSHOTS,
    SERVICE_MAP_SNAPSHOT_DAYS,
    ServiceMapEngineSchema,
    ServiceMapGraphSchema,
    ServiceMapStateSchema,
    type ServiceMapSection,
} from '@fullstack-starter/shared'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { carriesTraffic, topologyGraph, withoutTraffic } from './service-map-build.js'
import { planDelivery, type DeliveryPlan, type GraphReplacement, type StoredServiceMap } from './service-map-plan.js'

const MS_PER_DAY = 86_400_000
const NEWEST_ALWAYS_KEPT = 2
const EnginesSchema = z.array(ServiceMapEngineSchema)

type MapRecord = {
    state: string
    partial: boolean
    graph: unknown
    graph_hash: string | null
    snapshot_id: string | null
    engines: unknown
    collected_at: Date | null
    received_at: Date
}

function toStored(record: MapRecord): StoredServiceMap {
    const state = ServiceMapStateSchema.safeParse(record.state)
    const graph = ServiceMapGraphSchema.safeParse(record.graph)
    const engines = EnginesSchema.safeParse(record.engines)
    return {
        state: state.success ? state.data : 'unknown',
        partial: record.partial,
        graph: graph.success ? graph.data : null,
        graphHash: record.graph_hash,
        snapshotId: record.snapshot_id === null ? null : Number(record.snapshot_id),
        engines: engines.success ? engines.data : [],
        collectedAt: record.collected_at,
        receivedAt: record.received_at,
    }
}

/**
 * Stores the latest service map of a node and the earlier topologies. The latest map is overwritten by every delivery
 * that carries a graph, with its observed edges and traffic summary. An earlier topology holds the configured part of
 * the graph only and is only added when that topology changes, so repeated deliveries, observed edges that come and go
 * with the traffic and restarted pods never fill the history.
 */
@Injectable()
export class ServiceMapStore {
    /**
     * Records one delivery inside the ingest transaction of the node.
     * @param client Client of the ingest transaction.
     * @param nodeId Reporting node.
     * @param section Validated section.
     * @param receivedAt Server receive time.
     * @param trafficAllowed False while the policy of the node has the `trafficSummary` capability switched off.
     */
    async record(
        client: PoolClient,
        nodeId: string,
        section: ServiceMapSection,
        receivedAt: Date,
        trafficAllowed = true,
    ): Promise<void> {
        const previous = await this.load(client, nodeId)
        const plan = planDelivery(previous, section, receivedAt, trafficAllowed)
        const snapshotId = plan.replacement
            ? await this.snapshot(client, nodeId, previous, plan, plan.replacement, receivedAt)
            : (previous?.snapshotId ?? null)
        await this.save(client, nodeId, previous, plan, snapshotId, receivedAt)
    }

    /**
     * Removes the observed edges, the external nodes and the traffic summary from the latest map of a node, because
     * its policy switched the `trafficSummary` capability off. The configured topology and the earlier topologies stay,
     * as those never hold traffic.
     * @param client Client of the transaction that stores the capability report.
     * @param nodeId Node whose map is withdrawn.
     */
    async withdrawTraffic(client: PoolClient, nodeId: string): Promise<void> {
        const previous = await this.load(client, nodeId)
        if (previous?.graph == null || !carriesTraffic(previous.graph)) return
        await client.query('UPDATE monitor_service_map SET graph = $2::jsonb WHERE node_id = $1', [
            nodeId,
            JSON.stringify(withoutTraffic(previous.graph)),
        ])
    }

    private async load(client: PoolClient, nodeId: string): Promise<StoredServiceMap | null> {
        const { rows } = await client.query<MapRecord>(
            `SELECT state, partial, graph, graph_hash, snapshot_id, engines, collected_at, received_at
             FROM monitor_service_map WHERE node_id = $1 FOR UPDATE`,
            [nodeId],
        )
        return rows[0] ? toStored(rows[0]) : null
    }

    private async snapshot(
        client: PoolClient,
        nodeId: string,
        previous: StoredServiceMap | null,
        plan: DeliveryPlan,
        replacement: GraphReplacement,
        receivedAt: Date,
    ): Promise<number> {
        if (previous !== null && previous.snapshotId !== null && previous.graphHash === replacement.hash)
            return previous.snapshotId
        const topology = topologyGraph(replacement.graph)
        const { rows } = await client.query<{ id: string }>(
            `INSERT INTO monitor_service_map_snapshot
                 (node_id, collected_at, received_at, graph_hash, node_count, edge_count, partial, graph, engines)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb)
             RETURNING id`,
            [
                nodeId,
                replacement.collectedAt,
                receivedAt,
                replacement.hash,
                topology.nodes.length,
                topology.edges.length,
                plan.partial,
                JSON.stringify(topology),
                JSON.stringify(plan.engines),
            ],
        )
        const [row] = rows
        if (!row) throw new Error('The service map snapshot was not stored')
        const id = Number(row.id)
        await this.prune(client, nodeId, id, receivedAt)
        return id
    }

    private async prune(client: PoolClient, nodeId: string, keepId: number, at: Date): Promise<void> {
        await client.query(
            `DELETE FROM monitor_service_map_snapshot
             WHERE node_id = $1 AND id <> $2
               AND ((received_at < $3
                     AND id NOT IN (SELECT id FROM monitor_service_map_snapshot WHERE node_id = $1 ORDER BY id DESC LIMIT $5))
                    OR id NOT IN (SELECT id FROM monitor_service_map_snapshot WHERE node_id = $1 ORDER BY id DESC LIMIT $4))`,
            [
                nodeId,
                keepId,
                new Date(at.getTime() - SERVICE_MAP_SNAPSHOT_DAYS * MS_PER_DAY),
                SERVICE_MAP_MAX_SNAPSHOTS,
                NEWEST_ALWAYS_KEPT,
            ],
        )
    }

    private async save(
        client: PoolClient,
        nodeId: string,
        previous: StoredServiceMap | null,
        plan: DeliveryPlan,
        snapshotId: number | null,
        receivedAt: Date,
    ): Promise<void> {
        const { replacement } = plan
        const graph = replacement?.graph ?? previous?.graph ?? null
        await client.query(
            `INSERT INTO monitor_service_map
                 (node_id, state, partial, graph, graph_hash, snapshot_id, engines, collected_at, received_at)
             VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7::jsonb, $8, $9)
             ON CONFLICT (node_id) DO UPDATE SET
                 state = EXCLUDED.state, partial = EXCLUDED.partial, graph = EXCLUDED.graph,
                 graph_hash = EXCLUDED.graph_hash, snapshot_id = EXCLUDED.snapshot_id, engines = EXCLUDED.engines,
                 collected_at = EXCLUDED.collected_at, received_at = EXCLUDED.received_at`,
            [
                nodeId,
                plan.state,
                plan.partial,
                graph === null ? null : JSON.stringify(graph),
                replacement?.hash ?? previous?.graphHash ?? null,
                snapshotId,
                JSON.stringify(plan.engines),
                replacement ? replacement.collectedAt : (previous?.collectedAt ?? null),
                replacement ? receivedAt : (previous?.receivedAt ?? receivedAt),
            ],
        )
    }
}
