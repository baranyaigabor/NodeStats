import { z } from 'zod'
import {
    AuditRuleInputSchema,
    AuditRuleListSchema,
    AuditRuleSchema,
    NodeAuditEventsSchema,
    type AuditRule,
    type AuditRuleInput,
    type NodeAuditEvents,
} from '@fullstack-starter/shared'
import { parseApiResponse } from '@/lib/api/api-helper'
import { monitor } from '../data'
import { auditQuery, type AuditRange, type AuditServiceFilter } from './audit-model'

const RULES_PATH = '/audit/rules'
const DeletedSchema = z.object({ ok: z.literal(true) })

function rulePath(ruleId: string): string {
    return `${RULES_PATH}/${encodeURIComponent(ruleId)}`
}

/**
 * Reads the authentication counters the server kept for a node, the history behind the live report of the agent.
 * @param nodeId Node to read.
 * @param range Window and resolution.
 * @param nowMs End of the window in epoch milliseconds.
 * @param service Service to keep, asked of the server as an exact filter.
 * @param signal Cancels the request.
 */
export async function readAuditHistory(
    nodeId: string,
    range: AuditRange,
    nowMs: number,
    service: AuditServiceFilter,
    signal?: AbortSignal,
): Promise<NodeAuditEvents> {
    const path = `/nodes/${encodeURIComponent(nodeId)}/audit-events?${auditQuery(range, nowMs, service)}`
    return parseApiResponse(await monitor<unknown>(path, 'GET', undefined, signal), NodeAuditEventsSchema)
}

/**
 * Reads the failed authentication burst rules of the signed-in account.
 * @param signal Cancels the request.
 */
export async function readAuditRules(signal?: AbortSignal): Promise<AuditRule[]> {
    return parseApiResponse(await monitor<unknown>(RULES_PATH, 'GET', undefined, signal), AuditRuleListSchema).rules
}

/**
 * Creates a failed authentication burst rule. The input is validated against the contract before it leaves.
 * @param input Rule to create.
 */
export async function createAuditRule(input: AuditRuleInput): Promise<AuditRule> {
    const body = AuditRuleInputSchema.parse(input)
    return parseApiResponse(await monitor<unknown>(RULES_PATH, 'POST', body), AuditRuleSchema)
}

/**
 * Replaces a failed authentication burst rule.
 * @param ruleId Rule to replace.
 * @param input New content of the rule.
 */
export async function updateAuditRule(ruleId: string, input: AuditRuleInput): Promise<AuditRule> {
    const body = AuditRuleInputSchema.parse(input)
    return parseApiResponse(await monitor<unknown>(rulePath(ruleId), 'PUT', body), AuditRuleSchema)
}

/**
 * Deletes a failed authentication burst rule. The server closes the incidents of the rule.
 * @param ruleId Rule to delete.
 */
export async function deleteAuditRule(ruleId: string): Promise<void> {
    parseApiResponse(await monitor<unknown>(rulePath(ruleId), 'DELETE'), DeletedSchema)
}
