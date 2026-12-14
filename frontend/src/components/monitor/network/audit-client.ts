import { NodeAuditEventsSchema, type NodeAuditEvents } from '@fullstack-starter/shared'
import { parseApiResponse } from '@/lib/api/api-helper'
import { monitor } from '../data'
import { auditQuery, type AuditRange } from './audit-model'

/**
 * Reads the authentication counters the server kept for a node, the history behind the live report of the agent.
 * @param nodeId Node to read.
 * @param range Window and resolution.
 * @param nowMs End of the window in epoch milliseconds.
 * @param signal Cancels the request.
 */
export async function readAuditHistory(
    nodeId: string,
    range: AuditRange,
    nowMs: number,
    signal?: AbortSignal,
): Promise<NodeAuditEvents> {
    const path = `/nodes/${encodeURIComponent(nodeId)}/audit-events?${auditQuery(range, nowMs)}`
    return parseApiResponse(await monitor<unknown>(path, 'GET', undefined, signal), NodeAuditEventsSchema)
}
