import {
    CleanupChoiceRecordResultSchema,
    CleanupInventoryChangedSchema,
    CleanupInventoryViewSchema,
    CleanupJobListSchema,
    CleanupJobSchema,
    CleanupPinSuggestionListSchema,
    CleanupProtectedRefusalSchema,
    CleanupProtectionListSchema,
    CleanupProtectionSchema,
    type CleanupApprovalInput,
    type CleanupChoiceInput,
    type CleanupChoiceRecordResult,
    type CleanupDryRunInput,
    type CleanupInventoryView,
    type CleanupJob,
    type CleanupPinSuggestion,
    type CleanupProtection,
    type CleanupProtectionInput,
    type CleanupRetryInput,
} from '@fullstack-starter/shared'
import { apiFetch } from '@/lib/api/fetch'
import { apiUrl } from '@/lib/api/url'
import { localSectionTransport } from '@/lib/monitor/sections/section-local'
import { desktopPlatform } from '@/lib/native/desktop'
import { monitor } from '../data'
import { LOCAL_CLEANUP_NODE_ID, createLocalCleanupTransport } from './cleanup-local'
import { InventoryChangedError, ProtectedError, type CleanupTransport } from './cleanup-transport'

export { InventoryChangedError, ProtectedError, type CleanupTransport }

const nodePath = (nodeId: string) => `/nodes/${encodeURIComponent(nodeId)}/cleanup`

function messageOf(body: unknown): string {
    const message = (body as { message?: unknown } | null)?.message
    if (Array.isArray(message)) return message.join('. ')
    return typeof message === 'string' ? message : 'The request could not be completed.'
}

async function post(path: string, body: unknown): Promise<CleanupJob> {
    const response = await apiFetch(apiUrl(`/monitor${path}`), {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    })
    const data: unknown = await response.json().catch(() => null)
    if (response.ok) return CleanupJobSchema.parse(data)
    if (response.status === 401) throw new Error('Please log in again.')
    const protectedRefusal = CleanupProtectedRefusalSchema.safeParse(data)
    if (response.status === 409 && protectedRefusal.success) {
        throw new ProtectedError(
            protectedRefusal.data.message,
            protectedRefusal.data.protectedIds,
            protectedRefusal.data.items,
        )
    }
    const changed = CleanupInventoryChangedSchema.safeParse(data)
    if (response.status === 409 && changed.success) {
        throw new InventoryChangedError(changed.data.message, changed.data.changes)
    }
    throw new Error(messageOf(data))
}

/**
 * Reads what the host reports it could clean up, with the reason each object can or cannot be selected.
 * @param nodeId The node.
 * @param signal Cancels the read when the view goes away.
 */
export async function readCleanupInventory(nodeId: string, signal?: AbortSignal): Promise<CleanupInventoryView> {
    return CleanupInventoryViewSchema.parse(
        await monitor<unknown>(`${nodePath(nodeId)}/inventory`, 'GET', undefined, signal),
    )
}

/**
 * Reads the cleanup jobs of a node, newest first, each with the result of every item.
 * @param nodeId The node.
 * @param signal Cancels the read when the view goes away.
 */
export async function readCleanupJobs(nodeId: string, signal?: AbortSignal): Promise<CleanupJob[]> {
    return CleanupJobListSchema.parse(await monitor<unknown>(`${nodePath(nodeId)}/jobs`, 'GET', undefined, signal)).jobs
}

/**
 * Reads the explicit pins and pattern protections configured for a node.
 * @param nodeId The node.
 * @param signal Cancels the read when the view goes away.
 */
export async function readCleanupProtections(nodeId: string, signal?: AbortSignal): Promise<CleanupProtection[]> {
    return CleanupProtectionListSchema.parse(
        await monitor<unknown>(`${nodePath(nodeId)}/protections`, 'GET', undefined, signal),
    ).protections
}

/**
 * Adds an exact pin or pattern protection for a node.
 * @param nodeId The node.
 * @param input The protection rule.
 */
export async function addCleanupProtection(nodeId: string, input: CleanupProtectionInput): Promise<CleanupProtection> {
    const response = await apiFetch(apiUrl(`/monitor${nodePath(nodeId)}/protections`), {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
    })
    const data: unknown = await response.json().catch(() => null)
    if (response.ok) return CleanupProtectionSchema.parse(data)
    if (response.status === 401) throw new Error('Please log in again.')
    throw new Error(messageOf(data))
}

/**
 * Removes one cleanup protection rule from a node.
 * @param nodeId The node.
 * @param protectionId The protection rule id.
 */
export async function deleteCleanupProtection(nodeId: string, protectionId: string): Promise<void> {
    const response = await apiFetch(
        apiUrl(`/monitor${nodePath(nodeId)}/protections/${encodeURIComponent(protectionId)}`),
        { method: 'DELETE', cache: 'no-store' },
    )
    if (response.ok || response.status === 204) return
    const data: unknown = await response.json().catch(() => null)
    if (response.status === 401) throw new Error('Please log in again.')
    throw new Error(messageOf(data))
}

/**
 * Reads active pin suggestions surfaced after repeated unticks following "Select recommended".
 * @param nodeId The node.
 * @param signal Cancels the read when the view goes away.
 */
export async function readCleanupSuggestions(nodeId: string, signal?: AbortSignal): Promise<CleanupPinSuggestion[]> {
    return CleanupPinSuggestionListSchema.parse(
        await monitor<unknown>(`${nodePath(nodeId)}/suggestions`, 'GET', undefined, signal),
    ).suggestions
}

/**
 * Records that the user unticked an object or pattern after clicking "Select recommended".
 * @param nodeId The node.
 * @param input The unticked object or pattern.
 */
export async function recordCleanupUntick(
    nodeId: string,
    input: CleanupChoiceInput,
): Promise<CleanupChoiceRecordResult> {
    const response = await apiFetch(apiUrl(`/monitor${nodePath(nodeId)}/choices/untick`), {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
    })
    const data: unknown = await response.json().catch(() => null)
    if (response.ok) return CleanupChoiceRecordResultSchema.parse(data)
    if (response.status === 401) throw new Error('Please log in again.')
    throw new Error(messageOf(data))
}

/**
 * Dismisses one pin suggestion for a node.
 * @param nodeId The node.
 * @param suggestionId The suggestion id.
 */
export async function dismissCleanupSuggestion(nodeId: string, suggestionId: string): Promise<void> {
    const response = await apiFetch(
        apiUrl(`/monitor${nodePath(nodeId)}/suggestions/${encodeURIComponent(suggestionId)}/dismiss`),
        { method: 'POST', cache: 'no-store' },
    )
    if (response.ok || response.status === 204) return
    const data: unknown = await response.json().catch(() => null)
    if (response.status === 401) throw new Error('Please log in again.')
    throw new Error(messageOf(data))
}

/**
 * Starts the dry run of the selected objects. Nothing is removed by it.
 * @param nodeId The node.
 * @param input The selected objects, one by one.
 * @throws InventoryChangedError when a selected object moved since the inventory was read.
 */
export function startCleanupDryRun(nodeId: string, input: CleanupDryRunInput): Promise<CleanupJob> {
    return post(`${nodePath(nodeId)}/dry-runs`, input)
}

/**
 * Approves a finished dry run. This creates the one job that removes its items.
 * @param nodeId The node.
 * @param input The dry run to approve.
 * @throws InventoryChangedError when an item changed between the dry run and now.
 */
export function approveCleanupDryRun(nodeId: string, input: CleanupApprovalInput): Promise<CleanupJob> {
    return post(`${nodePath(nodeId)}/approvals`, input)
}

/**
 * Re-queues only the items of a job that failed in a way worth another attempt.
 * @param nodeId The node.
 * @param jobId The partial or failed job.
 * @param input Optional job id for the retry.
 */
export function retryCleanupJob(nodeId: string, jobId: string, input: CleanupRetryInput = {}): Promise<CleanupJob> {
    return post(`${nodePath(nodeId)}/jobs/${encodeURIComponent(jobId)}/retry`, input)
}

/**
 * The cleanup of a node of the server: every request goes through the server API, which relays it to the agent.
 * @param nodeId The node.
 */
export function serverCleanupTransport(nodeId: string): CleanupTransport {
    return {
        readInventory: (signal) => readCleanupInventory(nodeId, signal),
        readJobs: (signal) => readCleanupJobs(nodeId, signal),
        readProtections: (signal) => readCleanupProtections(nodeId, signal),
        addProtection: (input) => addCleanupProtection(nodeId, input),
        removeProtection: (id) => deleteCleanupProtection(nodeId, id),
        readSuggestions: (signal) => readCleanupSuggestions(nodeId, signal),
        recordUntick: (input) => recordCleanupUntick(nodeId, input),
        dismissSuggestion: (id) => dismissCleanupSuggestion(nodeId, id),
        startDryRun: (input) => startCleanupDryRun(nodeId, input),
        approve: (input) => approveCleanupDryRun(nodeId, input),
        retry: (jobId, input) => retryCleanupJob(nodeId, jobId, input),
    }
}

/**
 * The cleanup of the machine the desktop app runs on. It does not need the server, and signing in does not
 * change it: the local collector and the desktop shell are the more direct way to clean this machine.
 */
export function localCleanupTransport(): CleanupTransport {
    return createLocalCleanupTransport({
        platform: desktopPlatform(),
        readInventory: (signal = new AbortController().signal) =>
            localSectionTransport.read(LOCAL_CLEANUP_NODE_ID, 'cleanupInventory', signal),
        now: Date.now,
    })
}

/**
 * Chooses how a node is cleaned: through the desktop shell for the local machine, through the server for every
 * other node.
 * @param nodeId The node.
 * @param local Whether the node is the local desktop machine.
 */
export function cleanupTransportFor(nodeId: string, local: boolean): CleanupTransport {
    return local ? localCleanupTransport() : serverCleanupTransport(nodeId)
}
