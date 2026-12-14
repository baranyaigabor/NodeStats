'use client'

import { useState } from 'react'
import { BENCHMARK_CASES, BENCHMARK_RUN_BUDGET_MS, type BenchmarkCase } from '@fullstack-starter/shared'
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
import { loadStatement } from './benchmark-model'

/** What the user confirmed. */
export type BenchmarkChoice = { cases: BenchmarkCase[] }

const CASE_LABELS: Record<BenchmarkCase, string> = { cpu: 'CPU', memory: 'Memory', disk: 'Disk' }

function StartForm({ nodeName, onConfirm }: { nodeName: string; onConfirm: (choice: BenchmarkChoice) => void }) {
    const [cases, setCases] = useState<BenchmarkCase[]>([...BENCHMARK_CASES])
    const chosen = BENCHMARK_CASES.filter((name) => cases.includes(name))
    const toggle = (name: BenchmarkCase) =>
        setCases((current) => (current.includes(name) ? current.filter((entry) => entry !== name) : [...current, name]))
    return (
        <>
            <AlertDialogHeader>
                <AlertDialogTitle>Run a benchmark on {nodeName}?</AlertDialogTitle>
                <AlertDialogDescription>
                    The benchmark loads the host on purpose. Read what it does before you start it.
                </AlertDialogDescription>
            </AlertDialogHeader>
            <div className='grid gap-3 text-xs'>
                <fieldset className='grid gap-1.5'>
                    <legend className='mb-1 font-medium text-foreground'>Tests</legend>
                    <div className='flex flex-wrap gap-3'>
                        {BENCHMARK_CASES.map((name) => (
                            <label key={name} className='inline-flex items-center gap-1.5'>
                                <input
                                    type='checkbox'
                                    checked={cases.includes(name)}
                                    onChange={() => toggle(name)}
                                    className='size-3.5 accent-primary'
                                />
                                <span>{CASE_LABELS[name]}</span>
                            </label>
                        ))}
                    </div>
                </fieldset>
                <ul
                    aria-label='What the benchmark does'
                    className='grid gap-1 rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-amber-100'
                >
                    {loadStatement(nodeName, chosen).map((line) => (
                        <li key={line}>{line}</li>
                    ))}
                </ul>
            </div>
            <AlertDialogFooter>
                <AlertDialogCancel>Not now</AlertDialogCancel>
                <AlertDialogAction disabled={chosen.length === 0} onClick={() => onConfirm({ cases: chosen })}>
                    Start for up to {formatDuration(BENCHMARK_RUN_BUDGET_MS)}
                </AlertDialogAction>
            </AlertDialogFooter>
        </>
    )
}

/**
 * Asks the user to confirm a benchmark run: which tests, the longest it can take, and what load the run puts on the host.
 * Nothing starts before the confirm button is pressed.
 * @param open Whether the dialog is shown.
 * @param nodeName Display name of the host.
 * @param onOpenChange Called when the dialog opens or closes.
 * @param onConfirm Called with the choice when the user confirms.
 */
export default function BenchmarkStartDialog({
    open,
    nodeName,
    onOpenChange,
    onConfirm,
}: {
    open: boolean
    nodeName: string
    onOpenChange: (open: boolean) => void
    onConfirm: (choice: BenchmarkChoice) => void
}) {
    return (
        <AlertDialog open={open} onOpenChange={onOpenChange}>
            <AlertDialogContent className='data-[size=default]:sm:max-w-md'>
                <StartForm nodeName={nodeName} onConfirm={onConfirm} />
            </AlertDialogContent>
        </AlertDialog>
    )
}
