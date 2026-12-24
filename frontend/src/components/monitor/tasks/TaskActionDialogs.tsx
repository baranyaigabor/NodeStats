'use client'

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
import type { TaskTarget } from './task-model'

export interface TaskActionDialogsProps {
    nodeName: string
    target: TaskTarget | null
    confirmDisabled: boolean
    onOpenChange: (open: boolean) => void
    onConfirmForceQuit: () => void
}

export default function TaskActionDialogs({
    nodeName,
    target,
    confirmDisabled,
    onOpenChange,
    onConfirmForceQuit,
}: TaskActionDialogsProps) {
    return (
        <AlertDialog open={target !== null} onOpenChange={onOpenChange}>
            <AlertDialogContent>
                <AlertDialogHeader>
                    <AlertDialogTitle>Force quit {target?.name}?</AlertDialogTitle>
                    <AlertDialogDescription>
                        This will stop PID {target?.pid} on {nodeName} immediately. Unsaved work may be lost.
                    </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction variant='destructive' disabled={confirmDisabled} onClick={onConfirmForceQuit}>
                        Force quit
                    </AlertDialogAction>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    )
}
