'use client'

import { useState } from 'react'
import { LuFlaskConical } from 'react-icons/lu'
import type { SectionPanelProps } from '../sections/section-types'
import CleanupApprovalDialog from './CleanupApprovalDialog'
import CleanupChanges from './CleanupChanges'
import CleanupInventory from './CleanupInventory'
import CleanupJobHistory from './CleanupJobHistory'
import CleanupJobView from './CleanupJobView'
import { CleanupProtectedAlert } from './CleanupProtections'
import { cleanupGate } from './cleanup-gate'
import { canSelectFrom, jobDrift, selectionNames, selectionSummary, selectionText } from './cleanup-model'
import { useCleanup } from './useCleanup'

const FALLBACK_HOST_NAME = 'this host'

/**
 * The cleanup wizard of a host: select inventory objects one by one, dry run the selection, approve the dry run
 * to create one job and follow per-item results with a retry for the items that failed. Controls stay visible
 * when the host does not allow cleanup and then say why instead of hiding. The frame around it is drawn by the
 * panel registry.
 * @param props.nodeId The host.
 * @param props.nodeName Display name of the host, used in the confirmation.
 * @param props.capabilities What the host allows, as the server last reported it.
 * @param props.active Whether the workspace is visible and should keep the inventory fresh.
 * @param props.local Whether the host is the local desktop machine, which is cleaned through the desktop shell.
 */
export default function CleanupWizard({ nodeId, nodeName, capabilities, active, local = false }: SectionPanelProps) {
    const [approving, setApproving] = useState(false)
    const cleanup = useCleanup(nodeId, active, local)
    const viewed = cleanup.viewed
    const gate = cleanupGate(local, capabilities)
    const view = cleanup.inventory.status === 'ready' ? cleanup.inventory.view : undefined
    const summary = view ? selectionSummary(view, cleanup.selection) : undefined
    const jobBusy = cleanup.jobs.some((job) => job.status === 'queued' || job.status === 'running')
    const dryRunBlocked = !gate.enabled || !view || !canSelectFrom(view) || cleanup.busy || jobBusy
    const dryRunReason = gate.reason ?? (jobBusy ? 'A cleanup job is already queued or running on this host.' : null)

    return (
        <>
            <div className='-m-[14px] overflow-hidden rounded-[8px]'>
                <div className='grid gap-0.5 px-3.5 py-3'>
                    <p className='text-xs text-foreground'>
                        Free disk space by removing unused Docker and Kubernetes objects. It removes only what you
                        select, and a dry run shows what would go before anything is removed.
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
                            view={view}
                            refusal={cleanup.refusal}
                            protectedRefusal={cleanup.protectedRefusal}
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
                                    <CleanupProtectedAlert
                                        title={
                                            cleanup.protectedRefusal?.message ?? 'Protected objects cannot be removed.'
                                        }
                                        items={cleanup.protectedRefusal?.items ?? []}
                                        names={selectionNames(cleanup.selection)}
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
                                    protections={cleanup.protections}
                                    suggestions={cleanup.suggestions}
                                    pinBusy={cleanup.pinBusy}
                                    disabled={!gate.enabled}
                                    onToggle={cleanup.toggle}
                                    onToggleBundle={cleanup.toggleBundle}
                                    onSelect={cleanup.replaceSelection}
                                    onRecommendedSelected={cleanup.markRecommendedSelected}
                                    onAddProtection={(input) => void cleanup.addProtection(input)}
                                    onRemoveProtection={(id) => void cleanup.removeProtection(id)}
                                    onDismissSuggestion={(id) => void cleanup.dismissSuggestion(id)}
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
                view={view}
                nodeName={nodeName ?? FALLBACK_HOST_NAME}
                busy={cleanup.busy}
                onOpenChange={setApproving}
                onConfirm={(dryRun) => {
                    setApproving(false)
                    void cleanup.approve(dryRun)
                }}
            />
        </>
    )
}
