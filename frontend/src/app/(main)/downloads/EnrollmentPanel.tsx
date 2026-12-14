'use client'

import Link from 'next/link'
import { useState, type FormEvent } from 'react'
import { LuKeyRound, LuTerminal, LuTrash2 } from 'react-icons/lu'
import {
    ENROLLMENT_DEFAULT_TTL_MINUTES,
    ENROLLMENT_LABEL_MAX_LENGTH,
    type Enrollment,
    type EnrollmentCreated,
    type EnrollmentPlatform,
} from '@fullstack-starter/shared'
import CopyButton from './CopyButton'
import { formatCountdown, remainingMilliseconds } from './enrollment-countdown'
import { useEnrollments } from './EnrollmentsContext'
import { resolveServerOrigin } from './install-command'
import type { EnrollmentsState } from './use-enrollments-state'

/** What a panel needs to turn a fresh enrollment into the lines a user copies. */
export type EnrollmentCommandInput = {
    server: string
    token: string
    label?: string
}

/** The install target one panel generates a command for. */
export type EnrollmentTarget = {
    slot: string
    title: string
    caption: string
    prompt: string
    platform?: EnrollmentPlatform
    build: (input: EnrollmentCommandInput) => string[]
}

type Rendered = { lines: string[] } | { failure: string }

type PendingRowProps = {
    enrollment: Enrollment
    now: number
    busy: boolean
    onRevoke: (id: string) => void
}

type GeneratedCommandProps = {
    target: EnrollmentTarget
    enrollment: EnrollmentCreated
    enrollments: EnrollmentsState
}

function renderCommand(target: EnrollmentTarget, enrollment: EnrollmentCreated): Rendered {
    try {
        const server = resolveServerOrigin(process.env.NEXT_PUBLIC_API_URL, window.location.origin)
        const lines = target.build({ server, token: enrollment.token, label: enrollment.label ?? undefined })
        return { lines }
    } catch (failure) {
        return { failure: failure instanceof Error ? failure.message : 'The command could not be generated.' }
    }
}

function PendingRow({ enrollment, now, busy, onRevoke }: PendingRowProps) {
    const remaining = remainingMilliseconds(enrollment.expiresAt, now)
    return (
        <li className='dl-enroll-row'>
            <span className='dl-enroll-row-label'>{enrollment.label ?? 'Unnamed install command'}</span>
            <small>{enrollment.platform ?? 'any platform'}</small>
            <span className='dl-enroll-row-time'>{remaining > 0 ? formatCountdown(remaining) : 'expired'}</span>
            <button type='button' className='dl-copy-btn' disabled={busy} onClick={() => onRevoke(enrollment.id)}>
                <LuTrash2 aria-hidden='true' />
                <span>Revoke</span>
            </button>
        </li>
    )
}

function GeneratedCommand({ target, enrollment, enrollments }: GeneratedCommandProps) {
    const remaining = remainingMilliseconds(enrollment.expiresAt, enrollments.now)
    if (remaining === 0) {
        return (
            <p className='dl-enroll-expired' role='status'>
                This install command expired. Generate a new one to continue.
            </p>
        )
    }
    const rendered = renderCommand(target, enrollment)
    return (
        <div className='dl-terminal'>
            <div className='dl-terminal-head'>
                <LuTerminal aria-hidden='true' />
                <span>
                    {target.caption} · expires in <strong role='timer'>{formatCountdown(remaining)}</strong>
                </span>
                <span className='dl-enroll-actions'>
                    {'lines' in rendered && <CopyButton text={rendered.lines.join('\n')} label='Copy command' />}
                    <button
                        type='button'
                        className='dl-copy-btn'
                        disabled={enrollments.busy}
                        onClick={() => void enrollments.revoke(enrollment.id, target.slot)}
                    >
                        <LuTrash2 aria-hidden='true' />
                        <span>Revoke</span>
                    </button>
                </span>
            </div>
            {'lines' in rendered ? (
                <div className='dl-terminal-body'>
                    {rendered.lines.map((line) => (
                        <div key={line} className='dl-term-line'>
                            <span className='dl-term-prompt' aria-hidden='true'>
                                {target.prompt}
                            </span>
                            <code>{line}</code>
                        </div>
                    ))}
                </div>
            ) : (
                <p className='dl-terminal-foot' role='alert'>
                    {rendered.failure}
                </p>
            )}
            <div className='dl-terminal-foot'>
                <span>The token works once and is shown only here. Revoke it if you do not use it.</span>
            </div>
        </div>
    )
}

/**
 * Lets a signed-in user generate a one-time install command for one install target, watch its
 * countdown and revoke it. The static commands around it stay available for the pairing-code flow.
 */
export default function EnrollmentPanel({
    target,
    listPending = false,
}: {
    target: EnrollmentTarget
    listPending?: boolean
}) {
    const enrollments = useEnrollments()
    const [label, setLabel] = useState('')
    const created = enrollments.created[target.slot]
    const failure =
        enrollments.error?.slot === target.slot || (listPending && enrollments.error?.slot === null)
            ? enrollments.error
            : null
    const others = enrollments.pending.filter((enrollment) => enrollment.id !== created?.id)

    function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault()
        const trimmed = label.trim()
        void enrollments.generate(target.slot, {
            platform: target.platform,
            ...(trimmed ? { label: trimmed } : {}),
        })
    }

    return (
        <section className='dl-enroll' aria-labelledby={`enroll-title-${target.slot}`}>
            <div className='dl-enroll-head'>
                <h3 id={`enroll-title-${target.slot}`}>
                    <LuKeyRound aria-hidden='true' />
                    {target.title}
                </h3>
                <span>One-time token · valid for {ENROLLMENT_DEFAULT_TTL_MINUTES} minutes</span>
            </div>
            {!enrollments.signedIn ? (
                <p className='dl-enroll-hint'>
                    <Link href='/login?redirectTo=%2Fdownloads'>Sign in</Link> to generate a command that enrolls the
                    host into your account without a pairing code.
                </p>
            ) : (
                <>
                    <form className='dl-enroll-form' onSubmit={submit}>
                        <label htmlFor={`enroll-label-${target.slot}`}>Label</label>
                        <input
                            id={`enroll-label-${target.slot}`}
                            className='dl-enroll-input'
                            value={label}
                            maxLength={ENROLLMENT_LABEL_MAX_LENGTH}
                            placeholder='Optional, such as Build server'
                            autoComplete='off'
                            onChange={(event) => setLabel(event.target.value)}
                        />
                        <button type='submit' className='dl-enroll-generate' disabled={enrollments.busy}>
                            Generate install command
                        </button>
                    </form>
                    {failure && (
                        <p className='dl-enroll-error' role='alert'>
                            {failure.message}
                        </p>
                    )}
                    {created && <GeneratedCommand target={target} enrollment={created} enrollments={enrollments} />}
                    {listPending && others.length > 0 && (
                        <ul className='dl-enroll-list' aria-label='Pending install commands'>
                            {others.map((enrollment) => (
                                <PendingRow
                                    key={enrollment.id}
                                    enrollment={enrollment}
                                    now={enrollments.now}
                                    busy={enrollments.busy}
                                    onRevoke={(id) => void enrollments.revoke(id, null)}
                                />
                            ))}
                        </ul>
                    )}
                </>
            )}
        </section>
    )
}
