import type { LocalCleanupRisk } from '@/lib/native/desktop'
import type {
    CleanupApprovalInput,
    CleanupChoiceInput,
    CleanupChoiceRecordResult,
    CleanupDryRunInput,
    CleanupInventoryChange,
    CleanupInventoryView,
    CleanupJob,
    CleanupPinSuggestion,
    CleanupProtectedItem,
    CleanupProtection,
    CleanupProtectionInput,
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

/** The request was refused because one or more selected objects are protected by a pin, pattern, or keep label. */
export class ProtectedError extends Error {
    readonly protectedIds: readonly string[]
    readonly items: readonly CleanupProtectedItem[]

    constructor(message: string, protectedIds: readonly string[], items: readonly CleanupProtectedItem[]) {
        super(message)
        this.name = 'ProtectedError'
        this.protectedIds = protectedIds
        this.items = items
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
     * Reads explicit object pins and pattern protections configured for this host.
     * @param signal Cancels the read when the view goes away.
     */
    readProtections(signal?: AbortSignal): Promise<CleanupProtection[]>
    /**
     * Adds an exact object pin or pattern protection for this host.
     * @param input The protection rule to store.
     */
    addProtection(input: CleanupProtectionInput): Promise<CleanupProtection>
    /**
     * Removes one protection rule by id.
     * @param id Identifier of the protection rule.
     */
    removeProtection(id: string): Promise<void>
    /**
     * Reads active pin suggestions surfaced after repeated unticks following "Select recommended".
     * @param signal Cancels the read when the view goes away.
     */
    readSuggestions(signal?: AbortSignal): Promise<CleanupPinSuggestion[]>
    /**
     * Records that the user unticked an object or pattern after clicking "Select recommended".
     * @param input The unticked object or pattern.
     */
    recordUntick(input: CleanupChoiceInput): Promise<CleanupChoiceRecordResult>
    /**
     * Dismisses one pin suggestion by id.
     * @param id Identifier of the suggestion.
     */
    dismissSuggestion(id: string): Promise<void>
    /**
     * Starts the dry run of the selected objects. Nothing is removed by it.
     * @param input The selected objects, one by one.
     * @throws InventoryChangedError when a selected object moved since the inventory was read.
     * @throws ProtectedError when a selected object is protected.
     */
    startDryRun(input: CleanupDryRunInput): Promise<CleanupJob>
    /**
     * Approves a finished dry run. This creates the one job that removes its items.
     * @param input The dry run to approve.
     * @param risks How the wizard rates each item, for a transport that confirms natively. The server ignores it.
     * @throws InventoryChangedError when an item changed between the dry run and now.
     * @throws ProtectedError when an item is protected.
     */
    approve(input: CleanupApprovalInput, risks?: readonly LocalCleanupRisk[]): Promise<CleanupJob>
    /**
     * Re-runs only the items of a job that failed in a way worth another attempt.
     * @param jobId The partial or failed job.
     * @param input Optional job id for the retry.
     * @throws ProtectedError when an item is protected.
     */
    retry(jobId: string, input?: CleanupRetryInput): Promise<CleanupJob>
}
