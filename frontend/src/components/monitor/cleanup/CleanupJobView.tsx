'use client'

import { LuArrowLeft, LuLoaderCircle, LuRotateCcw, LuTrash2 } from 'react-icons/lu'
import {
    type CleanupInventoryChange,
    type CleanupInventoryView,
    type CleanupItemStatus,
    type CleanupJob,
    type CleanupJobItem,
    type CleanupProtectedItem,
} from '@fullstack-starter/shared'
import {
    approvableItems,
    isJobActive,
    itemBytesText,
    itemText,
    itemTone,
    jobHeadline,
    jobNames,
    kindLabel,
    retryableCount,
    totalsLine,
    type ItemTone,
} from './cleanup-model'
import CleanupChanges from './CleanupChanges'
import { CleanupProtectedAlert } from './CleanupProtections'
import { groupJobItemsByRisk } from './cleanup-risk'

const TONES: Record<ItemTone, string> = {
    good: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
    neutral: 'border-[#33353e] bg-[#1d1f25] text-muted-foreground',
    bad: 'border-rose-500/35 bg-rose-500/12 text-rose-300',
}

function ItemResult({ status, text }: { status: CleanupItemStatus; text: string }) {
    return (
        <span className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] ${TONES[itemTone(status)]}`}>
            {text}
        </span>
    )
}

function ItemRow({ item }: { item: CleanupJobItem }) {
    return (
        <tr data-item-id={item.id} data-item-status={item.status}>
            <td className='py-2 pr-2'>
                <span className='break-all text-foreground'>{item.name}</span>
                <span className='ml-2 text-muted-foreground'>{kindLabel(item.kind)}</span>
            </td>
            <td className='px-2 py-2'>
                <ItemResult status={item.status} text={itemText(item)} />
            </td>
            <td className='py-2 pl-2 text-right tabular-nums text-muted-foreground'>{itemBytesText(item)}</td>
        </tr>
    )
}

/**
 * One cleanup job: where it stands, what happened to every item and what the user can do next: approve a
 * finished dry run, retry the failed items or go back to the selection.
 * @param job The job shown.
 * @param disabledReason Why approving and retrying are switched off, or `null` when they are allowed.
 * @param busy Whether another request is in flight.
 * @param drift Objects of a dry run that changed in the inventory since it ran.
 * @param view The inventory as last read. Its assessments split the items by level, or `undefined` to list them as one.
 * @param refusal What the server refused the last request for, if it did.
 * @param onApprove Asks to approve the dry run.
 * @param onRetry Retries the failed items.
 * @param onBack Goes back to the selection.
 * @param onOpenSource Opens the job this one retries.
 */
export default function CleanupJobView({
    job,
    disabledReason,
    busy,
    drift,
    view,
    refusal,
    protectedRefusal,
    onApprove,
    onRetry,
    onBack,
    onOpenSource,
}: {
    job: CleanupJob
    disabledReason: string | null
    busy: boolean
    drift: readonly CleanupInventoryChange[]
    view: CleanupInventoryView | undefined
    refusal: { changes: readonly CleanupInventoryChange[]; message: string } | null
    protectedRefusal: { items: readonly CleanupProtectedItem[]; message: string } | null
    onApprove: () => void
    onRetry: () => void
    onBack: () => void
    onOpenSource: (jobId: string) => void
}) {
    const names = jobNames(job)
    const retryable = retryableCount(job)
    const approvable = approvableItems(job).length
    const groups = groupJobItemsByRisk(job, view)
    const blocked = busy || disabledReason !== null
    return (
        <div className='grid gap-3 px-3.5 py-3' data-testid='cleanup-job' data-job-status={job.status}>
            <div className='flex flex-wrap items-start justify-between gap-2'>
                <div className='grid gap-0.5'>
                    <p role='status' className='inline-flex items-center gap-2 text-xs font-medium text-foreground'>
                        {isJobActive(job) && (
                            <LuLoaderCircle
                                className='size-3.5 shrink-0 animate-spin text-primary'
                                aria-hidden='true'
                            />
                        )}
                        <span>{jobHeadline(job)}</span>
                    </p>
                    <p className='text-xs text-muted-foreground'>{totalsLine(job.totals)}</p>
                    {job.retryOf && (
                        <button
                            type='button'
                            onClick={() => onOpenSource(job.retryOf ?? '')}
                            className='w-fit text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground'
                        >
                            This retries failed items of an earlier cleanup. Open the original.
                        </button>
                    )}
                    {job.canApprove && job.approvableUntil && (
                        <p className='text-xs text-muted-foreground'>
                            Can be approved until {new Date(job.approvableUntil).toLocaleTimeString()}.
                        </p>
                    )}
                </div>
                <button
                    type='button'
                    onClick={onBack}
                    className='inline-flex h-7 items-center gap-1.5 rounded-lg border border-[#33353e] bg-[#1d1f25] px-2.5 text-xs hover:bg-[#23252c]'
                >
                    <LuArrowLeft className='size-3' aria-hidden='true' />
                    <span>Back to selection</span>
                </button>
            </div>
            <CleanupChanges
                testId='cleanup-drift'
                title='The inventory changed since this dry run. Approving is blocked until you select again.'
                changes={job.canApprove ? drift : []}
                names={names}
            />
            <CleanupProtectedAlert
                title={protectedRefusal?.message ?? 'Protected objects cannot be removed.'}
                items={protectedRefusal?.items ?? []}
                names={names}
            />
            <CleanupChanges
                testId='cleanup-refusal'
                title={refusal?.message ?? 'The inventory changed.'}
                changes={refusal?.changes ?? []}
                names={names}
            />
            <div className='overflow-x-auto'>
                <table aria-label='Cleanup items' className='w-full min-w-[520px] border-collapse text-left text-xs'>
                    <thead className='border-b border-[#282a31] text-[11px] font-medium uppercase tracking-wider text-muted-foreground'>
                        <tr>
                            <th scope='col' className='py-2 pr-2'>
                                Item
                            </th>
                            <th scope='col' className='px-2 py-2'>
                                Result
                            </th>
                            <th scope='col' className='py-2 pl-2 text-right'>
                                Size
                            </th>
                        </tr>
                    </thead>
                    {groups ? (
                        groups.map((group) => (
                            <tbody
                                key={group.key}
                                data-risk-group={group.key}
                                className='divide-y divide-[#22242a] border-t border-[#282a31]'
                            >
                                <tr>
                                    <th
                                        scope='rowgroup'
                                        colSpan={3}
                                        className='pb-1 pt-2.5 text-left text-xs font-medium text-foreground'
                                    >
                                        {group.label} · {group.items.length}
                                    </th>
                                </tr>
                                {group.items.map((item) => (
                                    <ItemRow key={item.id} item={item} />
                                ))}
                            </tbody>
                        ))
                    ) : (
                        <tbody className='divide-y divide-[#22242a]'>
                            {job.items.map((item) => (
                                <ItemRow key={item.id} item={item} />
                            ))}
                        </tbody>
                    )}
                </table>
            </div>
            <div className='flex flex-wrap items-center gap-2'>
                {job.canApprove && (
                    <button
                        type='button'
                        disabled={blocked || approvable === 0 || drift.length > 0}
                        onClick={onApprove}
                        className='inline-flex h-8 items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/12 px-3 text-xs font-medium text-rose-200 transition-colors hover:bg-rose-500/20 disabled:cursor-not-allowed disabled:opacity-50'
                    >
                        <LuTrash2 className='size-3.5' aria-hidden='true' />
                        <span>Approve and remove {approvable === 1 ? '1 item' : `${approvable} items`}…</span>
                    </button>
                )}
                {job.canRetry && retryable > 0 && (
                    <button
                        type='button'
                        disabled={blocked}
                        onClick={onRetry}
                        className='inline-flex h-8 items-center gap-1.5 rounded-lg border border-primary/40 bg-primary/12 px-3 text-xs font-medium text-primary transition-colors hover:bg-primary/20 disabled:cursor-not-allowed disabled:opacity-50'
                    >
                        <LuRotateCcw className='size-3.5' aria-hidden='true' />
                        <span>Retry {retryable === 1 ? '1 failed item' : `${retryable} failed items`}</span>
                    </button>
                )}
                {disabledReason && (job.canApprove || job.canRetry) && (
                    <span className='text-xs text-muted-foreground'>{disabledReason}</span>
                )}
            </div>
        </div>
    )
}
