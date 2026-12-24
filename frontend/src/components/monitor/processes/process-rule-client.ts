import { ProcessRuleListSchema, ProcessRuleSchema, type ProcessRule } from '@fullstack-starter/shared'
import { parseApiResponse } from '@/lib/api/api-helper'
import { createProcessRule, deleteProcessRule, listProcessRules, updateProcessRule } from '@/lib/api/generated/client'
import type { CreateProcessRuleBody, UpdateProcessRuleBody } from '@/lib/api/generated/models'
import type { ProcessRulePayload } from './process-rule-model'

/**
 * Reads the process alert rules of the signed-in account. The generated client sends the request, the shared schema
 * checks the answer.
 * @param signal Cancels the request.
 */
export async function readProcessRules(signal?: AbortSignal): Promise<ProcessRule[]> {
    const response = await listProcessRules(undefined, { signal })
    return parseApiResponse(response, ProcessRuleListSchema).rules
}

/**
 * Creates a rule when `id` is null, otherwise replaces the fields the payload carries on the existing rule.
 * @param id Rule to change, or null for a new rule.
 * @param payload Checked form values.
 */
export async function saveProcessRule(id: string | null, payload: ProcessRulePayload): Promise<ProcessRule> {
    if (id === null) {
        const response = await createProcessRule(payload as CreateProcessRuleBody)
        return parseApiResponse(response, ProcessRuleSchema)
    }
    const response = await updateProcessRule(id, payload as UpdateProcessRuleBody)
    return parseApiResponse(response, ProcessRuleSchema)
}

/**
 * Switches a rule on or off without sending the rest of its fields.
 * @param id Rule to change.
 * @param enabled New state.
 */
export async function setProcessRuleEnabled(id: string, enabled: boolean): Promise<ProcessRule> {
    const response = await updateProcessRule(id, { enabled })
    return parseApiResponse(response, ProcessRuleSchema)
}

/**
 * Deletes a rule. The server closes its incidents.
 * @param id Rule to delete.
 */
export async function removeProcessRule(id: string): Promise<void> {
    await deleteProcessRule(id)
}
