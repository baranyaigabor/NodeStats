'use client'

import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import type { AgentSettingsFieldError, AgentSettingsState } from '@/lib/native/agent-settings'
import {
    entryOf,
    errorsByKey,
    lockedNotice,
    nutDraftOf,
    nutPatch,
    sourceLabel,
    type NutDraft,
} from './agent-settings-model'

const FIELD_CLASS = 'h-8 min-w-0 rounded-md border border-border bg-background px-2 text-sm disabled:opacity-60'

const FIELDS = [
    { key: 'host', label: 'NUT server', placeholder: 'host name or address' },
    { key: 'port', label: 'Port', placeholder: '3493' },
    { key: 'ups', label: 'UPS name', placeholder: 'optional, the first UPS when empty' },
] as const

/**
 * Form for the connection to a Network UPS Tools server. The agent takes the connection as a whole, so it is saved
 * with one button, and an empty server removes it.
 * @param props.state Settings of the local agent.
 * @param props.busy Whether a change is being stored.
 * @param props.errors Keys the agent refused in the last change.
 * @param props.apply Stores a change.
 */
export function UpsEditor({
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
    const entry = entryOf(state, 'nut.host')
    const [draft, setDraft] = useState<NutDraft>(() => nutDraftOf(state))
    const [dirty, setDirty] = useState(false)
    const locked = entry ? lockedNotice(entry) : undefined
    const disabled = busy || !entry || !entry.editable || entry.locked
    const reasons = errorsByKey(errors)

    useEffect(() => {
        if (!dirty) setDraft(nutDraftOf(state))
    }, [state, dirty])

    const set = (key: keyof NutDraft, value: string) => {
        setDraft({ ...draft, [key]: value })
        setDirty(true)
    }
    const store = async (patch: Readonly<Record<string, unknown>>) => {
        if (await apply(patch)) setDirty(false)
    }

    return (
        <div className='grid gap-2' data-testid='ups-editor'>
            {FIELDS.map(({ key, label, placeholder }) => (
                <label key={key} className='grid gap-1 text-sm'>
                    {label}
                    <input
                        className={FIELD_CLASS}
                        placeholder={placeholder}
                        value={draft[key]}
                        disabled={disabled}
                        inputMode={key === 'port' ? 'numeric' : undefined}
                        onChange={(event) => set(key, event.target.value)}
                    />
                    {(reasons.get(`nut.${key}`) ?? []).map((reason) => (
                        <span key={reason} className='text-xs text-destructive' role='alert'>
                            {reason}
                        </span>
                    ))}
                </label>
            ))}
            {entry && <span className='text-xs text-muted-foreground'>{sourceLabel(entry.source)}</span>}
            {locked && (
                <span className='text-xs text-muted-foreground' data-locked='true'>
                    {locked}
                </span>
            )}
            <div className='flex gap-2'>
                <Button
                    type='button'
                    size='sm'
                    disabled={disabled || !dirty}
                    onClick={() => void store(nutPatch(draft))}
                >
                    Save UPS connection
                </Button>
                <Button
                    type='button'
                    variant='ghost'
                    size='sm'
                    disabled={disabled || entry?.source !== 'overlay'}
                    onClick={() => void store({ nut: null })}
                >
                    Remove
                </Button>
            </div>
        </div>
    )
}
