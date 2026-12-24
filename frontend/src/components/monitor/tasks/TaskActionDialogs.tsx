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
import type { PendingTaskAction } from './task-model'

export interface TaskActionDialogsProps {
    nodeName: string
    pending: PendingTaskAction | null
    confirmDisabled: boolean
    onOpenChange: (open: boolean) => void
    onConfirm: () => void
}

function priorityLabel(priority?: string): string {
    if (priority === 'low') return 'Low'
    if (priority === 'belowNormal') return 'Below normal'
    return 'Normal'
}

function dialogCopy(nodeName: string, pending: PendingTaskAction) {
    const { target, action, scope, priority, descendants, isUnixLowerPriorityWarning } = pending
    const isTree = scope === 'tree'
    const count = descendants?.length ?? 0

    switch (action) {
        case 'quit':
            return {
                title: isTree ? `Quit ${target.name} and its child processes?` : `Quit ${target.name}?`,
                description: isTree
                    ? `Sends a graceful quit request to PID ${target.pid} and ${count} descendant ${count === 1 ? 'process' : 'processes'} on ${nodeName}. Apps may ask to save unsaved work. NodeStats never escalates to force quit automatically.`
                    : `Sends a graceful quit request to PID ${target.pid} on ${nodeName}. Apps may ask to save unsaved work. NodeStats never escalates to force quit automatically.`,
                confirmLabel: isTree ? 'Quit tree' : 'Quit',
                destructive: false,
            }
        case 'forceQuit':
            return {
                title: isTree ? `Force quit ${target.name} and its child processes?` : `Force quit ${target.name}?`,
                description: isTree
                    ? `Stops PID ${target.pid} and ${count} descendant ${count === 1 ? 'process' : 'processes'} on ${nodeName} immediately. Unsaved work may be lost.`
                    : `This will stop PID ${target.pid} on ${nodeName} immediately. Unsaved work may be lost.`,
                confirmLabel: isTree ? 'Force quit tree' : 'Force quit',
                destructive: true,
            }
        case 'suspend':
            return {
                title: `Suspend ${target.name}?`,
                description: `Pauses PID ${target.pid} on ${nodeName}. Suspended processes stay suspended when NodeStats closes until you resume them.`,
                confirmLabel: 'Suspend',
                destructive: true,
            }
        case 'setPriority':
            return {
                title: `Change priority of ${target.name} to ${priorityLabel(priority)}?`,
                description: isUnixLowerPriorityWarning
                    ? `Changes PID ${target.pid} on ${nodeName} to ${priorityLabel(priority)}. Normal users on Unix cannot raise a process priority back up after lowering it.`
                    : `Changes PID ${target.pid} on ${nodeName} to ${priorityLabel(priority)}.`,
                confirmLabel: 'Change priority',
                destructive: false,
            }
        case 'resume':
            return {
                title: `Resume ${target.name}?`,
                description: `Resumes PID ${target.pid} on ${nodeName}.`,
                confirmLabel: 'Resume',
                destructive: false,
            }
    }
}

export default function TaskActionDialogs({
    nodeName,
    pending,
    confirmDisabled,
    onOpenChange,
    onConfirm,
}: TaskActionDialogsProps) {
    const copy = pending ? dialogCopy(nodeName, pending) : null
    const descendants = pending?.scope === 'tree' ? (pending.descendants ?? []) : []

    return (
        <AlertDialog open={pending !== null} onOpenChange={onOpenChange}>
            <AlertDialogContent>
                <AlertDialogHeader>
                    <AlertDialogTitle>{copy?.title}</AlertDialogTitle>
                    <AlertDialogDescription>{copy?.description}</AlertDialogDescription>
                </AlertDialogHeader>
                {pending?.scope === 'tree' && (
                    <div className='max-h-48 overflow-auto rounded-lg border border-[#2d3038] bg-[#121317] p-2 text-xs'>
                        <div className='mb-1.5 font-medium text-muted-foreground'>
                            Affected processes ({descendants.length + 1})
                        </div>
                        <ul className='space-y-1 font-mono text-[11px] text-foreground'>
                            <li className='flex items-center justify-between gap-2'>
                                <span className='truncate font-semibold'>{pending.target.name} (root)</span>
                                <span className='shrink-0 text-muted-foreground'>PID {pending.target.pid}</span>
                            </li>
                            {descendants.slice(0, 50).map((child) => (
                                <li
                                    key={`${child.pid}:${child.started}`}
                                    className='flex items-center justify-between gap-2 pl-3'
                                >
                                    <span className='truncate'>{child.name}</span>
                                    <span className='shrink-0 text-muted-foreground'>PID {child.pid}</span>
                                </li>
                            ))}
                            {descendants.length > 50 && (
                                <li className='pl-3 text-muted-foreground'>
                                    … and {descendants.length - 50} more descendant processes
                                </li>
                            )}
                            {descendants.length === 0 && (
                                <li className='pl-3 text-muted-foreground'>
                                    No child processes currently found (any spawned during exit will be checked).
                                </li>
                            )}
                        </ul>
                    </div>
                )}
                <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction
                        variant={copy?.destructive ? 'destructive' : 'default'}
                        disabled={confirmDisabled}
                        onClick={onConfirm}
                    >
                        {copy?.confirmLabel ?? 'Confirm'}
                    </AlertDialogAction>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    )
}
