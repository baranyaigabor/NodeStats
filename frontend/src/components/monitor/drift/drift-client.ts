import { NodeDriftSchema, type NodeDrift } from '@fullstack-starter/shared'
import { parseApiResponse } from '@/lib/api/api-helper'
import { monitor } from '../data'
import { driftQuery, type DriftRange } from './drift-model'

/** Most events one request asks for, the limit of the server. */
export const DRIFT_REQUEST_LIMIT = 500

/**
 * Reads the recorded configuration changes of a node and the state of its baselines.
 * @param nodeId Node to read.
 * @param range Window to read.
 * @param nowMs End of the window in epoch milliseconds.
 * @param signal Cancels the request.
 */
export async function readNodeDrift(
    nodeId: string,
    range: DriftRange,
    nowMs: number,
    signal?: AbortSignal,
): Promise<NodeDrift> {
    const path = `/nodes/${encodeURIComponent(nodeId)}/drift?${driftQuery(range, nowMs, DRIFT_REQUEST_LIMIT)}`
    return parseApiResponse(await monitor<unknown>(path, 'GET', undefined, signal), NodeDriftSchema)
}
