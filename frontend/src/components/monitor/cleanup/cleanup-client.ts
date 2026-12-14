import {
    CleanupInventoryChangedSchema,
    CleanupInventoryViewSchema,
    CleanupJobListSchema,
    CleanupJobSchema,
    type CleanupApprovalInput,
    type CleanupDryRunInput,
    type CleanupInventoryChange,
    type CleanupInventoryView,
    type CleanupJob,
    type CleanupRetryInput,
} from '@fullstack-starter/shared'
import { apiFetch } from '@/lib/api/fetch'
import { apiUrl } from '@/lib/api/url'
import { monitor } from '../data'

/** The server refused a request because the inventory is no longer what the user selected from. */
export class InventoryChangedError extends Error {
    readonly changes: readonly CleanupInventoryChange[]

    constructor(message: string, changes: readonly CleanupInventoryChange[]) {
        super(message)
        this.name = 'InventoryChangedError'
        this.changes = changes
    }
}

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
