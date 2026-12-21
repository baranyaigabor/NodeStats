'use client'

import { useState } from 'react'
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
import { formatDuration } from '../operation-format'
import HostLoadNotes from './HostLoadNotes'
import {
    STRESS_DURATION_MINUTES,
    WORKLOAD_OPTIONS,
    defaultLoadChoice,
    loadStartStatement,
    longestRunMs,
    toggleWorkload,
    workloadLabel,
    type LoadChoice,
    type LoadMode,
} from './load-choice'
import { useHostLoad } from './useHostLoad'

const TITLES: Record<LoadMode, string> = {
    stress: 'Run a stress test on',
    stability: 'Run a stability check on',
}

const DESCRIPTIONS: Record<LoadMode, string> = {
    stress: 'The stress test holds the host under full load for minutes on purpose. Read what it does before you start it.',
    stability:
        'The stability check loads the processor, the memory and the disk and verifies every result. Read what it does before you start it.',
}

function Checkbox({
    label,
    checked,
    onChange,
    description,
}: {
    label: string
    checked: boolean
    onChange: () => void
    description?: string
}) {
    return (
        <label className='inline-flex items-start gap-1.5'>
            <input
                type='checkbox'
                checked={checked}
                onChange={onChange}
                className='mt-0.5 size-3.5 shrink-0 accent-primary'
            />
            <span>
                {label}
                {description && <span className='block text-muted-foreground'>{description}</span>}
            </span>
        </label>
    )
}

function DurationPicker({ choice, onChange }: { choice: LoadChoice; onChange: (seconds: number) => void }) {
    if (choice.mode === 'stability') {
        return (
            <p className='text-foreground'>
                <span className='font-medium'>Duration:</span> about {formatDuration(choice.durationSeconds * 1000)} of
                load
            </p>
        )
    }
    return (
        <fieldset className='grid gap-1.5'>
            <legend className='mb-1 font-medium text-foreground'>Duration of the load</legend>
            <div className='flex flex-wrap gap-3' role='radiogroup' aria-label='Duration of the load'>
                {STRESS_DURATION_MINUTES.map((minutes) => (
                    <label key={minutes} className='inline-flex items-center gap-1.5'>
                        <input
                            type='radio'
                            name='stress-duration'
                            checked={choice.durationSeconds === minutes * 60}
                            onChange={() => onChange(minutes * 60)}
                            className='size-3.5 accent-primary'
                        />
                        <span>{minutes} min</span>
                    </label>
                ))}
            </div>
        </fieldset>
    )
}

function StartForm({
    nodeId,
    nodeName,
    mode,
    local,
    onConfirm,
}: {
    nodeId: string
    nodeName: string
    mode: LoadMode
    local: boolean
    onConfirm: (choice: LoadChoice) => void
}) {
    const [choice, setChoice] = useState<LoadChoice>(() => defaultLoadChoice(mode))
    const statement = loadStartStatement(nodeName, choice, local)
    const hostLoad = useHostLoad(nodeId, local, true)
    return (
        <>
            <AlertDialogHeader>
                <AlertDialogTitle>
                    {TITLES[mode]} {nodeName}?
                </AlertDialogTitle>
                <AlertDialogDescription>{DESCRIPTIONS[mode]}</AlertDialogDescription>
            </AlertDialogHeader>
            <div className='grid max-h-[60vh] gap-3 overflow-y-auto pr-1 text-xs'>
                <HostLoadNotes state={hostLoad} />
                <DurationPicker
                    choice={choice}
                    onChange={(durationSeconds) => setChoice({ ...choice, durationSeconds })}
                />
                <fieldset className='grid gap-1.5'>
                    <legend className='mb-1 font-medium text-foreground'>Workloads</legend>
                    <div className='flex flex-wrap gap-3'>
                        {WORKLOAD_OPTIONS[mode].map((workload) => (
                            <Checkbox
                                key={workload}
                                label={workloadLabel(workload)}
                                checked={choice.workloads.includes(workload)}
                                onChange={() =>
                                    setChoice({
                                        ...choice,
                                        workloads: toggleWorkload(mode, choice.workloads, workload),
                                    })
                                }
                            />
                        ))}
                    </div>
                    {mode === 'stress' && (
                        <p className='text-muted-foreground'>
                            Selected workloads run at the same time. Disk is off by default because it wears the drive.
                        </p>
                    )}
                </fieldset>
                {mode === 'stress' && (
                    <Checkbox
                        label='Verify results'
                        description='Also checks that the machine computes and stores correctly under this load, like a stability check.'
                        checked={choice.verifyResults}
                        onChange={() => setChoice({ ...choice, verifyResults: !choice.verifyResults })}
                    />
                )}
                <Checkbox
                    label='Allow on battery power'
                    description='A start on battery is refused unless you allow it. The run still stops if the machine switches to battery.'
                    checked={choice.allowOnBattery}
                    onChange={() => setChoice({ ...choice, allowOnBattery: !choice.allowOnBattery })}
                />
                <ul
                    aria-label='What the test does'
                    className='grid gap-1 rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-amber-100'
                >
                    {statement.map((line) => (
                        <li key={line}>{line}</li>
                    ))}
                </ul>
            </div>
            <AlertDialogFooter>
                <AlertDialogCancel>Not now</AlertDialogCancel>
                <AlertDialogAction disabled={choice.workloads.length === 0} onClick={() => onConfirm(choice)}>
                    Start for up to {formatDuration(longestRunMs(choice))}
                </AlertDialogAction>
            </AlertDialogFooter>
        </>
    )
}

/**
 * Asks the user to confirm a stress or stability run: how long the load lasts, which workloads run, whether
 * the results are verified and whether a start on battery power is allowed, together with the longest the run can
 * take including the cool-down, the load, the heat and noise and what Stop does. Nothing starts before the confirm
 * button is pressed.
 * The dialog also reads what the host does right now from its live sample and says so: the containers and services
 * that run with a production warning, how busy the processor already is, or that the host looks idle.
 * @param open Whether the dialog is shown.
 * @param nodeId The host.
 * @param mode The kind of test.
 * @param nodeName Display name of the host.
 * @param local Whether the host is the machine the app runs on.
 * @param onOpenChange Called when the dialog opens or closes.
 * @param onConfirm Called with the choice when the user confirms.
 */
export default function LoadStartDialog({
    open,
    nodeId,
    mode,
    nodeName,
    local,
    onOpenChange,
    onConfirm,
}: {
    open: boolean
    nodeId: string
    mode: LoadMode
    nodeName: string
    local: boolean
    onOpenChange: (open: boolean) => void
    onConfirm: (choice: LoadChoice) => void
}) {
    return (
        <AlertDialog open={open} onOpenChange={onOpenChange}>
            <AlertDialogContent className='data-[size=default]:sm:max-w-lg'>
                <StartForm nodeId={nodeId} nodeName={nodeName} mode={mode} local={local} onConfirm={onConfirm} />
            </AlertDialogContent>
        </AlertDialog>
    )
}
