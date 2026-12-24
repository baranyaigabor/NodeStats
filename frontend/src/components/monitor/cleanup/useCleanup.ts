import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
    type CleanupInventoryChange,
    type CleanupInventoryView,
    type CleanupJob,
    type CleanupProtectedItem,
    type CleanupProtection,
    type CleanupProtectionInput,
    type CleanupResourceView,
} from '@fullstack-starter/shared'
import { InventoryChangedError, ProtectedError, cleanupTransportFor } from './cleanup-client'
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

type Snapshot = {
    nodeId: string
    inventory: InventoryState
    jobs: CleanupJob[] | undefined
    protections: CleanupProtection[]
}
type Viewed = { nodeId: string; jobId: string | null | undefined }
type Chosen = { nodeId: string; selection: Selection }
type Refusal = { nodeId: string; changes: readonly CleanupInventoryChange[]; message: string }
type ProtectedRefusal = { nodeId: string; items: readonly CleanupProtectedItem[]; message: string }

/** The inventory, the jobs and the selection of one node together with the actions of the wizard. */
export type CleanupController = {
    inventory: InventoryState
    jobs: readonly CleanupJob[]
    protections: readonly CleanupProtection[]
    viewed: CleanupJob | undefined
    selection: Selection
    selectionChanges: readonly CleanupInventoryChange[]
    busy: boolean
    pinBusy: boolean
    actionError: string
    refusal: { changes: readonly CleanupInventoryChange[]; message: string } | null
    protectedRefusal: { items: readonly CleanupProtectedItem[]; message: string } | null
    toggle: (resource: CleanupResourceView) => void
    replaceSelection: (selection: Selection) => void
    dropChangedItems: () => void
    clearSelection: () => void
    addProtection: (input: CleanupProtectionInput) => Promise<void>
    removeProtection: (id: string) => Promise<void>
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
 * Follows the cleanup inventory, jobs and protections of a node while the workspace is visible, faster while a job
 * runs, and carries the user through select, dry run, approve and retry. Every action refreshes at once, a refused
 * request keeps the refusal so the wizard can show what changed or what is protected, and nothing of one node is
 * shown for another.
 * @param nodeId The node to follow.
 * @param active Whether the workspace is visible and should poll.
 * @param local Whether the node is the local desktop machine, which is cleaned through the desktop shell and not the server.
 */
export function useCleanup(nodeId: string, active: boolean, local = false): CleanupController {
    const transport = useMemo(() => cleanupTransportFor(nodeId, local), [nodeId, local])
    const [snapshot, setSnapshot] = useState<Snapshot>({
        nodeId,
        inventory: { status: 'loading' },
        jobs: undefined,
        protections: [],
    })
    const [viewedState, setViewedState] = useState<Viewed>({ nodeId, jobId: undefined })
    const [chosen, setChosen] = useState<Chosen>({ nodeId, selection: {} })
    const [refused, setRefused] = useState<Refusal | null>(null)
    const [protectedRefused, setProtectedRefused] = useState<ProtectedRefusal | null>(null)
    const [busy, setBusy] = useState(false)
    const [pinBusy, setPinBusy] = useState(false)
    const [actionError, setActionError] = useState('')
    const refresh = useRef<() => void>(() => undefined)

    useEffect(() => {
        if (!active) return
        const controller = new AbortController()
        let timer: ReturnType<typeof setTimeout> | undefined
        let latest: CleanupJob[] = []
        async function read() {
            const [inventory, jobs, protections] = await Promise.allSettled([
                transport.readInventory(controller.signal),
                transport.readJobs(controller.signal),
                transport.readProtections(controller.signal),
            ])
            if (controller.signal.aborted) return
            if (jobs.status === 'fulfilled') latest = jobs.value
            setSnapshot((previous) => {
                const current =
                    previous.nodeId === nodeId
                        ? previous
                        : { nodeId, inventory: { status: 'loading' } as const, jobs: undefined, protections: [] }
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
                    protections: protections.status === 'fulfilled' ? protections.value : current.protections,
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
    const protections = current?.protections ?? []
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
            setProtectedRefused(null)
            try {
                show(await action())
                onStarted?.()
            } catch (cause) {
                if (cause instanceof ProtectedError) {
                    setProtectedRefused({ nodeId, items: cause.items, message: cause.message })
                    refresh.current()
                } else if (cause instanceof InventoryChangedError) {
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

    const addProtection = useCallback(
        async (input: CleanupProtectionInput) => {
            setPinBusy(true)
            setActionError('')
            try {
                await transport.addProtection(input)
                if (input.kind === 'item') {
                    setChosen((previous) => {
                        if (previous.nodeId !== nodeId || !(input.value in previous.selection)) return previous
                        const next = { ...previous.selection }
                        delete next[input.value]
                        return { nodeId, selection: next }
                    })
                }
                refresh.current()
            } catch (cause) {
                setActionError(failure(cause, 'Could not protect the object.'))
            } finally {
                setPinBusy(false)
            }
        },
        [nodeId, transport],
    )

    const removeProtection = useCallback(
        async (id: string) => {
            setPinBusy(true)
            setActionError('')
            try {
                await transport.removeProtection(id)
                refresh.current()
            } catch (cause) {
                setActionError(failure(cause, 'Could not remove the protection.'))
            } finally {
                setPinBusy(false)
            }
        },
        [transport],
    )

    return {
        inventory,
        jobs,
        protections,
        viewed,
        selection,
        selectionChanges: selectionDrift(selection, view),
        busy,
        pinBusy,
        actionError,
        refusal: refused?.nodeId === nodeId ? refused : null,
        protectedRefusal: protectedRefused?.nodeId === nodeId ? protectedRefused : null,
        toggle: (resource) => setChosen({ nodeId, selection: toggleSelection(selection, resource) }),
        replaceSelection: (next) => setChosen({ nodeId, selection: next }),
        dropChangedItems: () =>
            setChosen({ nodeId, selection: dropChanged(selection, selectionDrift(selection, view)) }),
        clearSelection: () => setChosen({ nodeId, selection: {} }),
        addProtection,
        removeProtection,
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
            setProtectedRefused(null)
            setActionError('')
            setViewedState({ nodeId, jobId: id })
        },
        back: () => {
            setRefused(null)
            setProtectedRefused(null)
            setActionError('')
            setViewedState({ nodeId, jobId: null })
        },
    }
}
