'use client'

import { useEffect, useState } from 'react'
import { LuPlus, LuTrash2 } from 'react-icons/lu'
import { Button } from '@/components/ui/button'
import type { AgentSettingsFieldError, AgentSettingsState, UptimeLimits } from '@/lib/native/agent-settings'
import {
    EMPTY_CHECK,
    checksPatch,
    draftOf,
    draftProblem,
    entryOf,
    errorsByKey,
    lockedNotice,
    rowErrors,
    storedChecks,
    type CheckDraft,
} from './agent-settings-model'

const FIELD_CLASS = 'h-8 min-w-0 rounded-md border border-border bg-background px-2 text-sm disabled:opacity-60'

function range(label: string, limits: UptimeLimits['intervalSecs']): string {
    return `${label}, ${limits.min} to ${limits.max} seconds, ${limits.default} by default`
}

function CheckRow({
    draft,
    index,
    limits,
    disabled,
    reasons,
    onChange,
    onRemove,
}: {
    draft: CheckDraft
    index: number
    limits: UptimeLimits
    disabled: boolean
    reasons: readonly string[]
    onChange(next: CheckDraft): void
    onRemove(): void
}) {
    const set = <Key extends keyof CheckDraft>(key: Key, value: CheckDraft[Key]) => onChange({ ...draft, [key]: value })
    return (
        <li className='grid gap-2 rounded-md border border-border p-3' data-testid='uptime-row'>
            <div className='grid grid-cols-[1fr_6rem] gap-2'>
                <input
                    className={FIELD_CLASS}
                    aria-label={`Check ${index + 1} name`}
                    placeholder='Name'
                    maxLength={limits.nameMaxChars}
                    value={draft.name}
                    disabled={disabled}
                    onChange={(event) => set('name', event.target.value)}
                />
                <select
                    className={FIELD_CLASS}
                    aria-label={`Check ${index + 1} type`}
                    value={draft.kind}
                    disabled={disabled}
                    onChange={(event) => set('kind', event.target.value === 'tcp' ? 'tcp' : 'http')}
                >
                    <option value='http'>HTTP</option>
                    <option value='tcp'>TCP</option>
                </select>
            </div>
            <input
                className={FIELD_CLASS}
                aria-label={`Check ${index + 1} target`}
                placeholder={draft.kind === 'http' ? 'https://example.com/health' : 'host:port'}
                value={draft.target}
                disabled={disabled}
                onChange={(event) => set('target', event.target.value)}
            />
            <div className='grid grid-cols-2 gap-2 sm:grid-cols-4'>
                <input
                    className={FIELD_CLASS}
                    inputMode='numeric'
                    aria-label={`Check ${index + 1} interval`}
                    title={range('Interval', limits.intervalSecs)}
                    placeholder={`every ${limits.intervalSecs.default} s`}
                    value={draft.interval}
                    disabled={disabled}
                    onChange={(event) => set('interval', event.target.value)}
                />
                <input
                    className={FIELD_CLASS}
                    inputMode='numeric'
                    aria-label={`Check ${index + 1} timeout`}
                    title={range('Timeout', limits.timeoutSecs)}
                    placeholder={`timeout ${limits.timeoutSecs.default} s`}
                    value={draft.timeout}
                    disabled={disabled}
                    onChange={(event) => set('timeout', event.target.value)}
                />
                <input
                    className={FIELD_CLASS}
                    inputMode='numeric'
                    aria-label={`Check ${index + 1} failures before down`}
                    title={`Failures before the check is down, ${limits.failureThreshold.min} to ${limits.failureThreshold.max}, ${limits.failureThreshold.default} by default`}
                    placeholder={`${limits.failureThreshold.default} failures`}
                    value={draft.threshold}
                    disabled={disabled}
                    onChange={(event) => set('threshold', event.target.value)}
                />
                {draft.kind === 'http' && (
                    <input
                        className={FIELD_CLASS}
                        inputMode='numeric'
                        aria-label={`Check ${index + 1} expected status`}
                        placeholder='status 200'
                        value={draft.expectStatus}
                        disabled={disabled}
                        onChange={(event) => set('expectStatus', event.target.value)}
                    />
                )}
            </div>
            <div className='flex items-center justify-between gap-2'>
                <label className='flex items-center gap-2 text-xs'>
                    <input
                        type='checkbox'
                        className='accent-primary'
                        checked={draft.allowPrivate}
                        disabled={disabled}
                        onChange={(event) => set('allowPrivate', event.target.checked)}
                    />
                    Allow private network addresses
                </label>
                <Button
                    type='button'
                    variant='ghost'
                    size='icon-sm'
                    aria-label={`Remove check ${index + 1}`}
                    disabled={disabled}
                    onClick={onRemove}
                >
                    <LuTrash2 aria-hidden='true' />
                </Button>
            </div>
            {reasons.map((reason) => (
                <span key={reason} className='text-xs text-destructive' role='alert'>
                    {reason}
                </span>
            ))}
        </li>
    )
}

/**
 * Editor of the uptime checks. The limits are the agent's: the number of checks, the length of a name and the ranges
 * of the numbers come with the settings and are never part of this file. The agent clamps a number that is outside its
 * range and names a check it refuses, per row.
 * @param props.state Settings of the local agent.
 * @param props.busy Whether a change is being stored.
 * @param props.errors Keys the agent refused in the last change.
 * @param props.apply Stores a change.
 */
export function UptimeEditor({
    state,
    busy,
    errors,
    apply,
}: {
    state: AgentSettingsState
    busy: boolean
    errors: readonly AgentSettingsFieldError[]
    apply(patch: Readonly<Record<string, unknown>>): Promise<boolean>
}) {
    const entry = entryOf(state, 'uptime.check')
    const [drafts, setDrafts] = useState<readonly CheckDraft[]>(() => storedChecks(state).map(draftOf))
    const [dirty, setDirty] = useState(false)
    const [problem, setProblem] = useState<string>()
    const { limits } = state
    const locked = entry ? lockedNotice(entry) : undefined
    const disabled = busy || !entry || !entry.editable || entry.locked

    useEffect(() => {
        if (!dirty) setDrafts(storedChecks(state).map(draftOf))
    }, [state, dirty])

    const change = (next: readonly CheckDraft[]) => {
        setDrafts(next)
        setDirty(true)
        setProblem(undefined)
    }
    const save = async () => {
        const first = drafts.map((draft) => draftProblem(draft, limits.uptime)).find((found) => found !== undefined)
        if (first) return setProblem(first)
        if (await apply(checksPatch(drafts))) setDirty(false)
    }
    const general = errorsByKey(errors).get('uptime.check') ?? []

    return (
        <div className='grid gap-3' data-testid='uptime-editor'>
            {locked && (
                <span className='text-xs text-muted-foreground' data-locked='true'>
                    {locked}
                </span>
            )}
            {drafts.length === 0 && <p className='text-sm text-muted-foreground'>No checks are configured.</p>}
            <ul className='grid gap-2'>
                {drafts.map((draft, index) => (
                    <CheckRow
                        key={index}
                        draft={draft}
                        index={index}
                        limits={limits.uptime}
                        disabled={disabled}
                        reasons={rowErrors(errors, index)}
                        onChange={(next) => change(drafts.map((item, at) => (at === index ? next : item)))}
                        onRemove={() => change(drafts.filter((_, at) => at !== index))}
                    />
                ))}
            </ul>
            {state.uptimeRejected.map(({ name, reason }) => (
                <span key={`${name}:${reason}`} className='text-xs text-destructive' role='alert'>
                    The agent dropped {name}: {reason}
                </span>
            ))}
            {[...general, ...(problem ? [problem] : [])].map((reason) => (
                <span key={reason} className='text-xs text-destructive' role='alert'>
                    {reason}
                </span>
            ))}
            <div className='flex flex-wrap items-center gap-2'>
                <Button
                    type='button'
                    variant='outline'
                    size='sm'
                    disabled={disabled || drafts.length >= limits.uptime.maxChecks}
                    onClick={() => change([...drafts, EMPTY_CHECK])}
                >
                    <LuPlus aria-hidden='true' />
                    Add check
                </Button>
                <Button type='button' size='sm' disabled={disabled || !dirty} onClick={() => void save()}>
                    Save checks
                </Button>
                <span className='text-xs text-muted-foreground'>
                    {drafts.length} of {limits.uptime.maxChecks} checks
                </span>
            </div>
        </div>
    )
}
