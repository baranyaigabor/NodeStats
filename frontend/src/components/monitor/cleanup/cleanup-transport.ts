import type { LocalCleanupRisk } from '@/lib/native/desktop'
import type {
    CleanupApprovalInput,
    CleanupDryRunInput,
    CleanupInventoryChange,
    CleanupInventoryView,
    CleanupJob,
    CleanupRetryInput,
} from '@fullstack-starter/shared'

/** The request was refused because the inventory is no longer what the user selected from. */
export class InventoryChangedError extends Error {
    readonly changes: readonly CleanupInventoryChange[]

    constructor(message: string, changes: readonly CleanupInventoryChange[]) {
        super(message)
        this.name = 'InventoryChangedError'
        this.changes = changes
    }
}

/**
 * Where a cleanup runs. The wizard sees one flow, select, dry run, approve and per-item results, whichever
 * transport carries it: the server of a paired node, or the desktop shell for the machine the app runs on.
 */
export interface CleanupTransport {
    /**
     * Reads what the host reports it could clean up, with the reason each object can or cannot be selected.
     * @param signal Cancels the read when the view goes away.
     */
    readInventory(signal?: AbortSignal): Promise<CleanupInventoryView>
    /**
     * Reads the cleanup jobs, newest first, each with the result of every item.
     * @param signal Cancels the read when the view goes away.
     */
    readJobs(signal?: AbortSignal): Promise<CleanupJob[]>
    /**
     * Starts the dry run of the selected objects. Nothing is removed by it.
     * @param input The selected objects, one by one.
     * @throws InventoryChangedError when a selected object moved since the inventory was read.
     */
    startDryRun(input: CleanupDryRunInput): Promise<CleanupJob>
    /**
     * Approves a finished dry run. This creates the one job that removes its items.
     * @param input The dry run to approve.
     * @param risks How the wizard rates each item, for a transport that confirms natively. The server ignores it.
     * @throws InventoryChangedError when an item changed between the dry run and now.
     */
    approve(input: CleanupApprovalInput, risks?: readonly LocalCleanupRisk[]): Promise<CleanupJob>
    /**
     * Re-runs only the items of a job that failed in a way worth another attempt.
     * @param jobId The partial or failed job.
     * @param input Optional job id for the retry.
     */
    retry(jobId: string, input?: CleanupRetryInput): Promise<CleanupJob>
}
