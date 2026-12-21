'use client'

import { useState } from 'react'
import { type CleanupInventoryView, type CleanupJob } from '@fullstack-starter/shared'
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { formatBytes } from '../operation-format'
import { approvableItems, approvalStatement } from './cleanup-model'
import {
    acknowledgementText,
    approvalReasons,
    approvalRisk,
    isApprovalConfirmed,
    mediumSummaryText,
    type ApprovalRisk,
    type RiskedItem,
} from './cleanup-risk'

function HighRiskItem({
    entry,
    acknowledged,
    onChange,
}: {
    entry: RiskedItem
    acknowledged: boolean
    onChange: (acknowledged: boolean) => void
}) {
    const { item, assessment } = entry
    return (
        <li
            data-testid='cleanup-high-risk-item'
            data-item-id={item.id}
            className='grid gap-1 rounded-lg border border-rose-500/35 bg-rose-500/10 p-2.5'
        >
            <p className='break-all font-medium text-rose-200'>
                {item.name}
                {item.estimatedBytes !== null && (
                    <span className='ml-2 font-normal text-muted-foreground'>
                        about {formatBytes(item.estimatedBytes)}
                    </span>
                )}
            </p>
            <ul className='list-disc pl-4 text-muted-foreground'>
                {approvalReasons(assessment).map((reason) => (
                    <li key={reason}>{reason}</li>
                ))}
            </ul>
            <label className='flex items-start gap-2 text-foreground'>
                <input
                    type='checkbox'
                    checked={acknowledged}
                    onChange={(event) => onChange(event.target.checked)}
                    className='mt-0.5 size-3.5 accent-primary'
                />
                <span>{acknowledgementText(item.name, assessment)}</span>
            </label>
        </li>
    )
}

function ApprovalBody({
    dryRun,
    risk,
    nodeName,
    busy,
    onConfirm,
}: {
    dryRun: CleanupJob
    risk: ApprovalRisk | null
    nodeName: string
    busy: boolean
    onConfirm: (dryRun: CleanupJob) => void
}) {
    const [acknowledged, setAcknowledged] = useState<ReadonlySet<string>>(new Set())
    const items = approvableItems(dryRun)
    const count = items.length
    const [headline, ...details] = approvalStatement(dryRun, nodeName)
    const high = risk?.high ?? []
    const confirmed = isApprovalConfirmed(risk, acknowledged)

    function acknowledge(id: string, checked: boolean) {
        setAcknowledged((previous) => {
            const next = new Set(previous)
            if (checked) next.add(id)
            else next.delete(id)
            return next
        })
    }

    return (
        <>
            <AlertDialogHeader>
                <AlertDialogTitle>
                    Remove {count === 1 ? '1 item' : `${count} items`} from {nodeName}?
                </AlertDialogTitle>
                <AlertDialogDescription>{headline}</AlertDialogDescription>
            </AlertDialogHeader>
            {risk && risk.mediumCount > 0 && (
                <p data-testid='cleanup-medium-summary' className='text-xs text-amber-200'>
                    {mediumSummaryText(risk.mediumCount, risk.mediumBytes)}
                </p>
            )}
            {high.length > 0 && (
                <div className='grid gap-1.5 text-xs' data-testid='cleanup-high-risk'>
                    <p className='font-medium text-rose-200'>
                        {high.length === 1 ? '1 item is high risk.' : `${high.length} items are high risk.`} Confirm
                        each one to continue.
                    </p>
                    <ul className='grid gap-2'>
                        {high.map((entry) => (
                            <HighRiskItem
                                key={entry.item.id}
                                entry={entry}
                                acknowledged={acknowledged.has(entry.item.id)}
                                onChange={(checked) => acknowledge(entry.item.id, checked)}
                            />
                        ))}
                    </ul>
                </div>
            )}
            <ul className='grid gap-1 text-xs text-muted-foreground'>
                {details.map((line) => (
                    <li key={line}>{line}</li>
                ))}
            </ul>
            <AlertDialogFooter>
                <AlertDialogCancel>Not now</AlertDialogCancel>
                <AlertDialogAction
                    variant='destructive'
                    disabled={busy || count === 0 || !confirmed}
                    onClick={() => onConfirm(dryRun)}
                >
                    Remove {count === 1 ? '1 item' : `${count} items`}
                </AlertDialogAction>
            </AlertDialogFooter>
        </>
    )
}

/**
 * The last confirmation before a cleanup removes anything. It lists what goes, says that removal cannot be
 * undone and creates the one job only when the destructive button is pressed. High risk items are listed apart
 * with their reasons and each needs its own checkbox before the button works, medium risk items get one summary
 * line, and a selection of only safe and low risk items sees the plain dialog.
 * @param dryRun The finished dry run to approve, or `undefined` when the dialog is closed.
 * @param view The inventory as last read, which holds the risk of every item.
 * @param nodeName Display name of the host.
 * @param busy Whether another request is in flight.
 * @param onOpenChange Called when the dialog closes.
 * @param onConfirm Called when the user approves.
 */
export default function CleanupApprovalDialog({
    dryRun,
    view,
    nodeName,
    busy,
    onOpenChange,
    onConfirm,
}: {
    dryRun: CleanupJob | undefined
    view: CleanupInventoryView | undefined
    nodeName: string
    busy: boolean
    onOpenChange: (open: boolean) => void
    onConfirm: (dryRun: CleanupJob) => void
}) {
    const risk = dryRun ? approvalRisk(approvableItems(dryRun), view) : null
    return (
        <AlertDialog open={dryRun !== undefined} onOpenChange={onOpenChange}>
            <AlertDialogContent
                className={risk ? 'max-h-[85vh] overflow-y-auto data-[size=default]:sm:max-w-lg' : undefined}
            >
                {dryRun && (
                    <ApprovalBody
                        key={dryRun.id}
                        dryRun={dryRun}
                        risk={risk}
                        nodeName={nodeName}
                        busy={busy}
                        onConfirm={onConfirm}
                    />
                )}
            </AlertDialogContent>
        </AlertDialog>
    )
}
