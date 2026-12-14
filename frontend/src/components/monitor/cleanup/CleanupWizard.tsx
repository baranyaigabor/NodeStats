'use client'

import { useState } from 'react'
import { LuEraser, LuFlaskConical } from 'react-icons/lu'
import { type NodeCapabilityStatus } from '@fullstack-starter/shared'
import { operationGate } from '../operation-gate'
import CleanupApprovalDialog from './CleanupApprovalDialog'
import CleanupChanges from './CleanupChanges'
import CleanupInventory from './CleanupInventory'
import CleanupJobHistory from './CleanupJobHistory'
import CleanupJobView from './CleanupJobView'
import { canSelectFrom, jobDrift, selectionNames, selectionSummary, selectionText } from './cleanup-model'
import { useCleanup } from './useCleanup'

/**
 * The cleanup section of a host: select inventory objects one by one, dry run the selection, approve the dry run
 * to create one job and follow per-item results with a retry for the items that failed. Controls stay visible
 * when the host does not allow cleanup and then say why instead of hiding.
 * @param nodeId The host.
 * @param nodeName Display name of the host, used in the confirmation.
 * @param capabilities What the host allows, as the server last reported it.
 * @param active Whether the workspace is visible and should keep the inventory fresh.
 */
export default function CleanupWizard({
    nodeId,
    nodeName,
    capabilities,
    active,
}: {
    nodeId: string
    nodeName: string
    capabilities: NodeCapabilityStatus | undefined
    active: boolean
}) {
    const [approving, setApproving] = useState(false)
    const cleanup = useCleanup(nodeId, active)
    const viewed = cleanup.viewed
    const gate = operationGate(capabilities, 'cleanup')
    const view = cleanup.inventory.status === 'ready' ? cleanup.inventory.view : undefined
    const summary = view ? selectionSummary(view, cleanup.selection) : undefined
    const jobBusy = cleanup.jobs.some((job) => job.status === 'queued' || job.status === 'running')
    const dryRunBlocked = !gate.enabled || !view || !canSelectFrom(view) || cleanup.busy || jobBusy
    const dryRunReason = gate.reason ?? (jobBusy ? 'A cleanup job is already queued or running on this host.' : null)

    return (
        <section className='mt-6' aria-label='Cleanup'>
            <div className='overview-title'>
                <h2>Cleanup</h2>
                <span>
                    <LuEraser aria-hidden='true' />
                    Removes only what you select
                </span>
            </div>
            <div className='overflow-hidden rounded-xl border border-[#2d2f37] bg-[#16171c]/95'>
                <div className='grid gap-0.5 px-3.5 py-3'>
                    <p className='text-xs text-foreground'>
                        Free disk space by removing unused Docker and Kubernetes objects. A dry run shows what would go
                        before anything is removed.
                    </p>
                    {dryRunReason && (
                        <p data-testid='cleanup-blocked' className='text-xs text-muted-foreground'>
                            {dryRunReason}
                        </p>
                    )}
                </div>
                {cleanup.actionError && (
                    <p role='alert' className='border-t border-[#262830] px-3.5 py-2 text-xs text-rose-300'>
                        {cleanup.actionError}
                    </p>
                )}
                {viewed ? (
                    <div className='border-t border-[#262830]'>
                        <CleanupJobView
                            job={viewed}
                            disabledReason={gate.reason}
                            busy={cleanup.busy}
                            drift={jobDrift(viewed, view)}
                            refusal={cleanup.refusal}
                            onApprove={() => setApproving(true)}
                            onRetry={() => void cleanup.retry(viewed)}
                            onBack={cleanup.back}
                            onOpenSource={cleanup.open}
                        />
                    </div>
                ) : (
                    <div className='border-t border-[#262830]'>
                        {cleanup.inventory.status === 'loading' && (
                            <p role='status' className='px-3.5 py-3 text-xs text-muted-foreground'>
                                Loading the cleanup inventory…
                            </p>
                        )}
                        {cleanup.inventory.status === 'error' && (
                            <p role='alert' className='px-3.5 py-3 text-xs text-rose-300'>
                                {cleanup.inventory.message}
                            </p>
                        )}
                        {view && (
                            <>
                                <div className='grid gap-2 px-3.5 pt-3'>
                                    <CleanupChanges
                                        testId='cleanup-selection-changes'
                                        title='Some selected objects changed since you selected them.'
                                        changes={cleanup.selectionChanges}
                                        names={selectionNames(cleanup.selection)}
                                        action={
                                            <button
                                                type='button'
                                                onClick={cleanup.dropChangedItems}
                                                className='w-fit rounded-lg border border-amber-500/40 px-2.5 py-1 text-xs hover:bg-amber-500/15'
                                            >
                                                Drop the changed objects
                                            </button>
                                        }
                                    />
                                    <CleanupChanges
                                        testId='cleanup-refusal'
                                        title={cleanup.refusal?.message ?? 'The inventory changed.'}
                                        changes={cleanup.refusal?.changes ?? []}
                                        names={selectionNames(cleanup.selection)}
                                    />
                                </div>
                                <CleanupInventory
                                    view={view}
                                    selection={cleanup.selection}
                                    disabled={!gate.enabled}
                                    onToggle={cleanup.toggle}
                                />
                                <div className='flex flex-wrap items-center justify-between gap-2 border-t border-[#262830] px-3.5 py-3'>
                                    <p
                                        data-testid='cleanup-selection-summary'
                                        className='text-xs text-muted-foreground'
                                    >
                                        {summary ? selectionText(summary) : ''}
                                    </p>
                                    <div className='flex items-center gap-2'>
                                        {summary && summary.count > 0 && (
                                            <button
                                                type='button'
                                                onClick={cleanup.clearSelection}
                                                className='text-xs text-muted-foreground hover:text-foreground'
                                            >
                                                Clear selection
                                            </button>
                                        )}
                                        <button
                                            type='button'
                                            disabled={
                                                dryRunBlocked ||
                                                !summary ||
                                                summary.count === 0 ||
                                                cleanup.selectionChanges.length > 0
                                            }
                                            onClick={() => void cleanup.startDryRun()}
                                            className='inline-flex h-8 items-center gap-1.5 rounded-lg border border-primary/40 bg-primary/12 px-3 text-xs font-medium text-primary transition-colors hover:bg-primary/20 disabled:cursor-not-allowed disabled:opacity-50'
                                        >
                                            <LuFlaskConical className='size-3.5' aria-hidden='true' />
                                            <span>Dry run selection</span>
                                        </button>
                                    </div>
                                </div>
                            </>
                        )}
                    </div>
                )}
                <CleanupJobHistory jobs={cleanup.jobs} openId={viewed?.id} onOpen={cleanup.open} />
            </div>
            <CleanupApprovalDialog
                dryRun={approving ? viewed : undefined}
                nodeName={nodeName}
                busy={cleanup.busy}
                onOpenChange={setApproving}
                onConfirm={(dryRun) => {
                    setApproving(false)
                    void cleanup.approve(dryRun)
                }}
            />
        </section>
    )
}
