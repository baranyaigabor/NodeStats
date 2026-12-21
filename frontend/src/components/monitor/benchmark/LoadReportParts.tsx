'use client'

import type { ReactNode } from 'react'
import { LuCircleAlert, LuCircleCheck, LuOctagonX } from 'react-icons/lu'
import type { BenchmarkStopReason } from '@fullstack-starter/shared'
import { isSafetyStop, stopReasonLabel } from './stress-report-model'
import type { VerificationOutcome, VerificationView } from './stability-report-model'

const OUTCOME_TONES: Record<VerificationOutcome, string> = {
    passed: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200',
    passedStopped: 'border-amber-500/35 bg-amber-500/12 text-amber-100',
    failed: 'border-rose-500/35 bg-rose-500/12 text-rose-200',
}

/**
 * A boxed notice in the report of a load run.
 * @param props.tone The color of the box.
 * @param props.testId Test id of the box.
 * @param props.children The words of the notice.
 */
export function Callout({
    tone,
    testId,
    children,
}: {
    tone: 'warning' | 'danger' | 'info'
    testId?: string
    children: ReactNode
}) {
    const tones = {
        warning: 'border-amber-500/30 bg-amber-500/10 text-amber-100',
        danger: 'border-rose-500/35 bg-rose-500/10 text-rose-200',
        info: 'border-[#33353e] bg-[#1d1f25] text-muted-foreground',
    }
    const Icon = tone === 'danger' ? LuOctagonX : tone === 'warning' ? LuCircleAlert : LuCircleCheck
    return (
        <p
            role={tone === 'info' ? 'note' : 'alert'}
            data-testid={testId}
            className={`flex gap-2 rounded-lg border p-2.5 text-xs ${tones[tone]}`}
        >
            <Icon className='mt-0.5 size-3.5 shrink-0' aria-hidden='true' />
            <span>{children}</span>
        </p>
    )
}

/**
 * Says why a load run ended early. A safety rule of the agent is a warning, a request or a time limit is a plain note.
 * @param props.reason The stop reason of the report.
 */
export function StopNotice({ reason }: { reason: BenchmarkStopReason | undefined }) {
    if (!reason) return null
    return (
        <Callout tone={isSafetyStop(reason) ? 'warning' : 'info'} testId='stop-reason'>
            {stopReasonLabel(reason)}
        </Callout>
    )
}

/**
 * The outcome of a verification with the number of wrong results per tested part, the workers and patterns that were
 * wrong and the recorded locations.
 * @param props.view The view of the verification.
 */
export function VerificationDetails({ view }: { view: VerificationView }) {
    return (
        <div className='grid gap-2' data-testid='verification' data-outcome={view.outcome}>
            <p
                className={`inline-flex w-fit items-center rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${OUTCOME_TONES[view.outcome]}`}
            >
                {view.outcomeLabel}
                {view.totalMismatches > 0 &&
                    ` · ${view.totalMismatches.toLocaleString('en-US')} wrong ${view.totalMismatches === 1 ? 'result' : 'results'}`}
            </p>
            <ul aria-label='Verified parts' className='grid gap-1.5 text-xs'>
                {view.parts.map((part) => (
                    <li key={part.case} data-case={part.case} data-mismatches={part.mismatches}>
                        <div className='flex flex-wrap items-baseline gap-x-2'>
                            <b className='text-foreground'>{part.label}</b>
                            <span className={part.mismatches === 0 ? 'text-emerald-300' : 'text-rose-300'}>
                                {part.mismatches === 0
                                    ? 'no wrong result'
                                    : `${part.mismatches.toLocaleString('en-US')} wrong`}
                            </span>
                            {part.detail && <span className='text-muted-foreground'>{part.detail}</span>}
                        </div>
                        {part.rows.length > 0 && (
                            <ul className='mt-0.5 grid gap-0.5 pl-3 text-rose-200'>
                                {part.rows.map((row) => (
                                    <li key={row.key}>
                                        {row.label}: {row.mismatches} recorded
                                    </li>
                                ))}
                            </ul>
                        )}
                    </li>
                ))}
            </ul>
            {view.locations.length > 0 && (
                <div className='grid gap-1 text-xs'>
                    <b className='text-foreground'>Where the errors were found</b>
                    <ul
                        aria-label='Locations of the errors'
                        className='grid gap-0.5 font-mono text-[11px] text-rose-200'
                    >
                        {view.locations.map((location) => (
                            <li key={location.key}>{location.text}</li>
                        ))}
                    </ul>
                    {view.omitted > 0 && (
                        <p className='text-muted-foreground'>
                            {view.omitted.toLocaleString('en-US')} further{' '}
                            {view.omitted === 1 ? 'error was' : 'errors were'} counted but not located.
                        </p>
                    )}
                </div>
            )}
        </div>
    )
}
