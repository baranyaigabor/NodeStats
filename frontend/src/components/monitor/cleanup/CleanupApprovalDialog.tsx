'use client'

import { type CleanupJob } from '@fullstack-starter/shared'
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
import { approvableItems, approvalStatement } from './cleanup-model'

/**
 * The last confirmation before a cleanup removes anything. It lists what goes, says that removal cannot be
 * undone and creates the one job only when the destructive button is pressed.
 * @param dryRun The finished dry run to approve, or `undefined` when the dialog is closed.
 * @param nodeName Display name of the host.
 * @param busy Whether another request is in flight.
 * @param onOpenChange Called when the dialog closes.
 * @param onConfirm Called when the user approves.
 */
export default function CleanupApprovalDialog({
    dryRun,
    nodeName,
    busy,
    onOpenChange,
    onConfirm,
}: {
    dryRun: CleanupJob | undefined
    nodeName: string
    busy: boolean
    onOpenChange: (open: boolean) => void
    onConfirm: (dryRun: CleanupJob) => void
}) {
    const count = dryRun ? approvableItems(dryRun).length : 0
    const [headline, ...details] = dryRun ? approvalStatement(dryRun, nodeName) : ['']
    return (
        <AlertDialog open={dryRun !== undefined} onOpenChange={onOpenChange}>
            <AlertDialogContent>
                <AlertDialogHeader>
                    <AlertDialogTitle>
                        Remove {count === 1 ? '1 item' : `${count} items`} from {nodeName}?
                    </AlertDialogTitle>
                    <AlertDialogDescription>{headline}</AlertDialogDescription>
                </AlertDialogHeader>
                <ul className='grid gap-1 text-xs text-muted-foreground'>
                    {details.map((line) => (
                        <li key={line}>{line}</li>
                    ))}
                </ul>
                <AlertDialogFooter>
                    <AlertDialogCancel>Not now</AlertDialogCancel>
                    <AlertDialogAction
                        variant='destructive'
                        disabled={busy || count === 0}
                        onClick={() => dryRun && onConfirm(dryRun)}
                    >
                        Remove {count === 1 ? '1 item' : `${count} items`}
                    </AlertDialogAction>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    )
}
