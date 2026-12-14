import {
    NodeServiceMapSchema,
    ServiceMapComparisonSchema,
    ServiceMapSnapshotListSchema,
    type NodeServiceMap,
    type ServiceMapComparison,
    type ServiceMapSnapshotSummary,
} from '@fullstack-starter/shared'
import { parseApiResponse } from '@/lib/api/api-helper'
import { monitor } from '../data'

function mapPath(nodeId: string): string {
    return `/nodes/${encodeURIComponent(nodeId)}/service-map`
}

/**
 * Reads the latest service map the server assembled for a node: the access state, the freshness, the engines and
 * the last known graph.
 * @param nodeId Node to read.
 * @param signal Cancels the request.
 */
export async function readServiceMap(nodeId: string, signal?: AbortSignal): Promise<NodeServiceMap> {
    return parseApiResponse(await monitor<unknown>(mapPath(nodeId), 'GET', undefined, signal), NodeServiceMapSchema)
}

/**
 * Reads the stored earlier topologies of a node, newest first.
 * @param nodeId Node to read.
 * @param signal Cancels the request.
 */
export async function readSnapshots(nodeId: string, signal?: AbortSignal): Promise<ServiceMapSnapshotSummary[]> {
    const body = await monitor<unknown>(`${mapPath(nodeId)}/snapshots`, 'GET', undefined, signal)
    return parseApiResponse(body, ServiceMapSnapshotListSchema).snapshots
}

/**
 * Compares an earlier topology with the latest one.
 * @param nodeId Node to read.
 * @param baseId Snapshot to compare with.
 * @param signal Cancels the request.
 */
export async function readComparison(
    nodeId: string,
    baseId: string,
    signal?: AbortSignal,
): Promise<ServiceMapComparison> {
    const path = `${mapPath(nodeId)}/compare?${new URLSearchParams({ base: baseId })}`
    return parseApiResponse(await monitor<unknown>(path, 'GET', undefined, signal), ServiceMapComparisonSchema)
}
