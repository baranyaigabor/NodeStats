import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
    type CleanupInventoryChange,
    type CleanupInventoryView,
    type CleanupJob,
    type CleanupResourceView,
} from '@fullstack-starter/shared'
import { InventoryChangedError, cleanupTransportFor } from './cleanup-client'
import {
    activeJobOf,
    approvableItems,
    dropChanged,
    pollDelayMs,
    selectionDrift,
    selectionItems,
    toggleSelection,
    type Selection,
} from './cleanup-model'
import { nativeRisks } from './cleanup-risk'

const FALLBACK_POLL_MS = 10_000

/** What the wizard can be showing of the inventory. */
export type InventoryState =
    { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; view: CleanupInventoryView }

type Snapshot = { nodeId: string; inventory: InventoryState; jobs: CleanupJob[] | undefined }
type Viewed = { nodeId: string; jobId: string | null | undefined }
type Chosen = { nodeId: string; selection: Selection }
type Refusal = { nodeId: string; changes: readonly CleanupInventoryChange[]; message: string }

/** The inventory, the jobs and the selection of one node together with the actions of the wizard. */
export type CleanupController = {
    inventory: InventoryState
    jobs: readonly CleanupJob[]
    viewed: CleanupJob | undefined
    selection: Selection
    selectionChanges: readonly CleanupInventoryChange[]
    busy: boolean
    actionError: string
    refusal: { changes: readonly CleanupInventoryChange[]; message: string } | null
    toggle: (resource: CleanupResourceView) => void
    replaceSelection: (selection: Selection) => void
    dropChangedItems: () => void
    clearSelection: () => void
    startDryRun: () => Promise<void>
    approve: (dryRun: CleanupJob) => Promise<void>
    retry: (job: CleanupJob) => Promise<void>
    open: (jobId: string) => void
    back: () => void
}

function failure(cause: unknown, fallback: string): string {
    return cause instanceof Error ? cause.message : fallback
}

function mergeJob(jobs: readonly CleanupJob[], job: CleanupJob): CleanupJob[] {
    return jobs.some((entry) => entry.id === job.id)
        ? jobs.map((entry) => (entry.id === job.id ? job : entry))
        : [job, ...jobs]
}

/**
 * Follows the cleanup inventory and jobs of a node while the workspace is visible, faster while a job runs,
 * and carries the user through select, dry run, approve and retry. Every action refreshes at once, a refused
 * request keeps the refusal so the wizard can show what changed, and nothing of one node is shown for another.
 * @param nodeId The node to follow.
 * @param active Whether the workspace is visible and should poll.
 * @param local Whether the node is the local desktop machine, which is cleaned through the desktop shell and not the server.
 */
export function useCleanup(nodeId: string, active: boolean, local = false): CleanupController {
    const transport = useMemo(() => cleanupTransportFor(nodeId, local), [nodeId, local])
    const [snapshot, setSnapshot] = useState<Snapshot>({ nodeId, inventory: { status: 'loading' }, jobs: undefined })
    const [viewedState, setViewedState] = useState<Viewed>({ nodeId, jobId: undefined })
    const [chosen, setChosen] = useState<Chosen>({ nodeId, selection: {} })
    const [refused, setRefused] = useState<Refusal | null>(null)
    const [busy, setBusy] = useState(false)
    const [actionError, setActionError] = useState('')
    const refresh = useRef<() => void>(() => undefined)

    useEffect(() => {
        if (!active) return
        const controller = new AbortController()
        let timer: ReturnType<typeof setTimeout> | undefined
        let latest: CleanupJob[] = []
        async function read() {
            const [inventory, jobs] = await Promise.allSettled([
                transport.readInventory(controller.signal),
                transport.readJobs(controller.signal),
            ])
            if (controller.signal.aborted) return
            if (jobs.status === 'fulfilled') latest = jobs.value
            setSnapshot((previous) => {
                const current =
                    previous.nodeId === nodeId
                        ? previous
                        : { nodeId, inventory: { status: 'loading' } as const, jobs: undefined }
                return {
                    nodeId,
                    inventory:
                        inventory.status === 'fulfilled'
                            ? { status: 'ready', view: inventory.value }
                            : current.inventory.status === 'ready'
                              ? current.inventory
                              : {
                                    status: 'error',
                                    message: failure(inventory.reason, 'Could not load the inventory.'),
                                },
                    jobs: jobs.status === 'fulfilled' ? jobs.value : current.jobs,
                }
            })
            timer = setTimeout(read, pollDelayMs(latest, document.hidden, Date.now()) ?? FALLBACK_POLL_MS)
        }
        refresh.current = () => {
            clearTimeout(timer)
            void read()
        }
        void read()
        return () => {
            controller.abort()
            clearTimeout(timer)
        }
    }, [nodeId, active, transport])

    const current = snapshot.nodeId === nodeId ? snapshot : undefined
    const inventory: InventoryState = current?.inventory ?? { status: 'loading' }
    const jobs = current?.jobs ?? []
    const view = inventory.status === 'ready' ? inventory.view : undefined
    const jobId = viewedState.nodeId === nodeId ? viewedState.jobId : undefined
    const viewed =
        jobId === undefined ? activeJobOf(jobs) : jobId === null ? undefined : jobs.find((job) => job.id === jobId)
    const selection = chosen.nodeId === nodeId ? chosen.selection : {}

    const show = useCallback(
        (job: CleanupJob) => {
            setSnapshot((previous) => ({ ...previous, jobs: mergeJob(previous.jobs ?? [], job) }))
            setViewedState({ nodeId, jobId: job.id })
            refresh.current()
        },
        [nodeId],
    )

    const run = useCallback(
        async (action: () => Promise<CleanupJob>, fallback: string, onStarted?: () => void) => {
            setBusy(true)
            setActionError('')
            setRefused(null)
            try {
                show(await action())
                onStarted?.()
            } catch (cause) {
                if (cause instanceof InventoryChangedError) {
                    setRefused({ nodeId, changes: cause.changes, message: cause.message })
                    refresh.current()
                } else {
                    setActionError(failure(cause, fallback))
                }
            } finally {
                setBusy(false)
            }
        },
        [nodeId, show],
    )

    return {
        inventory,
        jobs,
        viewed,
        selection,
        selectionChanges: selectionDrift(selection, view),
        busy,
        actionError,
        refusal: refused?.nodeId === nodeId ? refused : null,
        toggle: (resource) => setChosen({ nodeId, selection: toggleSelection(selection, resource) }),
        replaceSelection: (next) => setChosen({ nodeId, selection: next }),
        dropChangedItems: () =>
            setChosen({ nodeId, selection: dropChanged(selection, selectionDrift(selection, view)) }),
        clearSelection: () => setChosen({ nodeId, selection: {} }),
        startDryRun: () =>
            run(() => transport.startDryRun({ items: selectionItems(selection) }), 'Could not start the dry run.'),
        approve: (dryRun) =>
            run(
                () => transport.approve({ dryRunId: dryRun.id }, nativeRisks(approvableItems(dryRun), view)),
                'Could not approve the cleanup.',
                () => setChosen({ nodeId, selection: {} }),
            ),
        retry: (job) => run(() => transport.retry(job.id), 'Could not retry the failed items.'),
        open: (id) => {
            setRefused(null)
            setActionError('')
            setViewedState({ nodeId, jobId: id })
        },
        back: () => {
            setRefused(null)
            setActionError('')
            setViewedState({ nodeId, jobId: null })
        },
    }
}
