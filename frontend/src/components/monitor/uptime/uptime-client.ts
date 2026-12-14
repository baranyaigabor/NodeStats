import {
    NodeUptimeSchema,
    UPTIME_TLS_DEFAULT_DAYS,
    UptimeEventListSchema,
    UptimeHistorySchema,
    UptimeRuleInputSchema,
    UptimeRuleListSchema,
    UptimeRuleSchema,
    type NodeUptime,
    type UptimeEventList,
    type UptimeHistory,
    type UptimeRule,
    type UptimeRuleInput,
} from '@fullstack-starter/shared'
import { parseApiResponse } from '@/lib/api/api-helper'
import { monitor } from '../data'

const RULES_PATH = '/uptime/rules'
const HISTORY_HOURS = 24
const MS_PER_HOUR = 3_600_000
const HISTORY_LIMIT = 500
const EVENT_LIMIT = 20

function nodePath(nodeId: string): string {
    return `/nodes/${encodeURIComponent(nodeId)}/uptime`
}

/**
 * Reads the record the server keeps for the checks of a node: the identity, since when a state holds, and the
 * staleness the server judged.
 * @param nodeId Node to read.
 * @param signal Cancels the request.
 */
export async function readNodeUptime(nodeId: string, signal?: AbortSignal): Promise<NodeUptime> {
    return parseApiResponse(await monitor<unknown>(nodePath(nodeId), 'GET', undefined, signal), NodeUptimeSchema)
}

/**
 * Reads the last day of results of one check.
 * @param nodeId Node of the check.
 * @param checkId Identity of the check at the server.
 * @param nowMs End of the window in epoch milliseconds.
 * @param signal Cancels the request.
 */
export async function readCheckHistory(
    nodeId: string,
    checkId: string,
    nowMs: number,
    signal?: AbortSignal,
): Promise<UptimeHistory> {
    const query = new URLSearchParams({
        from: new Date(nowMs - HISTORY_HOURS * MS_PER_HOUR).toISOString(),
        to: new Date(nowMs).toISOString(),
        limit: String(HISTORY_LIMIT),
    })
    const path = `${nodePath(nodeId)}/${encodeURIComponent(checkId)}/history?${query}`
    return parseApiResponse(await monitor<unknown>(path, 'GET', undefined, signal), UptimeHistorySchema)
}

/**
 * Reads the latest state changes of the checks of a node.
 * @param nodeId Node to read.
 * @param signal Cancels the request.
 */
export async function readUptimeEvents(nodeId: string, signal?: AbortSignal): Promise<UptimeEventList> {
    const path = `${nodePath(nodeId)}/events?limit=${EVENT_LIMIT}`
    return parseApiResponse(await monitor<unknown>(path, 'GET', undefined, signal), UptimeEventListSchema)
}

/**
 * Reads the uptime alert rules of the signed-in account.
 * @param signal Cancels the request.
 */
export async function readUptimeRules(signal?: AbortSignal): Promise<UptimeRule[]> {
    return parseApiResponse(await monitor<unknown>(RULES_PATH, 'GET', undefined, signal), UptimeRuleListSchema).rules
}

/**
 * Builds the input of the certificate rule template for one check. The template fires when the certificate expires in
 * less than 14 days or does not validate, and it covers exactly this check of this node.
 * @param nodeId Node of the check.
 * @param checkName Name of the check.
 */
export function certificateRuleInput(nodeId: string, checkName: string): UptimeRuleInput {
    return UptimeRuleInputSchema.parse({
        kind: 'tls-expiry',
        daysBefore: UPTIME_TLS_DEFAULT_DAYS,
        nodeId,
        checkName,
    })
}

/**
 * Creates the 14 day certificate rule of a check through the alert rule template of the server.
 * @param nodeId Node of the check.
 * @param checkName Name of the check.
 */
export async function createCertificateRule(nodeId: string, checkName: string): Promise<UptimeRule> {
    const input = certificateRuleInput(nodeId, checkName)
    return parseApiResponse(await monitor<unknown>(RULES_PATH, 'POST', input), UptimeRuleSchema)
}
