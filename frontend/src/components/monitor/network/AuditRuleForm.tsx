'use client'

import { useState, type FormEvent } from 'react'
import {
    AUDIT_BURST_KINDS,
    AUDIT_BURST_MAX_THRESHOLD,
    AUDIT_BURST_MAX_WINDOW_MINUTES,
    AUDIT_BURST_MIN_THRESHOLD,
    AUDIT_BURST_MIN_WINDOW_MINUTES,
    AUDIT_EVENT_SERVICES,
    type AlertNoDataBehavior,
    type AuditRuleInput,
} from '@fullstack-starter/shared'
import { Button } from '@/components/ui/button'
import { NO_DATA_OPTIONS } from '../anomaly/NoDataSelect'
import { kindView } from './audit-model'
import { draftToInput, toggleValue, type AuditRuleDraft, type RuleScope } from './audit-rules-model'

const SCOPE_OPTIONS: readonly { value: RuleScope; label: string }[] = [
    { value: 'node', label: 'This node' },
    { value: 'all', label: 'Every node' },
]

function failureMessage(error: unknown): string {
    return error instanceof Error ? error.message : 'The rule could not be saved.'
}

function CheckList<Value extends string>({
    legend,
    values,
    selected,
    label,
    onToggle,
}: {
    legend: string
    values: readonly Value[]
    selected: readonly Value[]
    label: (value: Value) => string
    onToggle: (value: Value) => void
}) {
    return (
        <fieldset className='audit-rule-choices'>
            <legend>{legend}</legend>
            {values.map((value) => (
                <label key={value} className='insight-check'>
                    <input type='checkbox' checked={selected.includes(value)} onChange={() => onToggle(value)} />
                    {label(value)}
                </label>
            ))}
        </fieldset>
    )
}

/**
 * Form of a failed authentication burst rule. It checks the draft against the contract before anything is sent, keeps
 * the draft and shows the message when the server refuses it, and leaves closing to the caller after a save.
 * @param props.initial Draft to start from.
 * @param props.nodeId Node whose panel is open, used for a rule that covers this node only.
 * @param props.title Accessible name of the form.
 * @param props.submitLabel Text of the save button.
 * @param props.onSave Stores the rule and rejects with the reason when it cannot.
 * @param props.onCancel Closes the form without saving.
 */
export default function AuditRuleForm({
    initial,
    nodeId,
    title,
    submitLabel,
    onSave,
    onCancel,
}: {
    initial: AuditRuleDraft
    nodeId: string
    title: string
    submitLabel: string
    onSave: (input: AuditRuleInput) => Promise<void>
    onCancel: () => void
}) {
    const [draft, setDraft] = useState(initial)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string>()
    const change = (patch: Partial<AuditRuleDraft>) => setDraft((current) => ({ ...current, ...patch }))
    const submit = async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault()
        const result = draftToInput(draft, nodeId)
        if (!result.ok) {
            setError(result.message)
            return
        }
        setBusy(true)
        setError(undefined)
        try {
            await onSave(result.input)
        } catch (failure) {
            setError(failureMessage(failure))
            setBusy(false)
        }
    }
    return (
        <form className='audit-rule-form' aria-label={title} onSubmit={submit} noValidate>
            <div className='audit-rule-grid'>
                <label className='audit-rule-field'>
                    Failed events (threshold)
                    <input
                        type='number'
                        inputMode='numeric'
                        min={AUDIT_BURST_MIN_THRESHOLD}
                        max={AUDIT_BURST_MAX_THRESHOLD}
                        value={draft.threshold}
                        onChange={(event) => change({ threshold: event.target.value })}
                    />
                </label>
                <label className='audit-rule-field'>
                    Window in minutes
                    <input
                        type='number'
                        inputMode='numeric'
                        min={AUDIT_BURST_MIN_WINDOW_MINUTES}
                        max={AUDIT_BURST_MAX_WINDOW_MINUTES}
                        value={draft.windowMinutes}
                        onChange={(event) => change({ windowMinutes: event.target.value })}
                    />
                </label>
                <label className='audit-rule-field'>
                    Covers
                    <select
                        className='insight-select'
                        value={draft.scope}
                        onChange={(event) => change({ scope: event.target.value as RuleScope })}
                    >
                        {SCOPE_OPTIONS.map(({ value, label }) => (
                            <option key={value} value={value}>
                                {label}
                            </option>
                        ))}
                    </select>
                </label>
                <label className='audit-rule-field'>
                    When the events are unknown
                    <select
                        className='insight-select'
                        value={draft.noData}
                        onChange={(event) => change({ noData: event.target.value as AlertNoDataBehavior })}
                    >
                        {NO_DATA_OPTIONS.map(({ value, label }) => (
                            <option key={value} value={value}>
                                {label}
                            </option>
                        ))}
                    </select>
                </label>
            </div>
            <CheckList
                legend='Count these events'
                values={AUDIT_BURST_KINDS}
                selected={draft.kinds}
                label={(kind) => kindView(kind).label}
                onToggle={(kind) => change({ kinds: toggleValue(draft.kinds, kind) })}
            />
            <CheckList
                legend='Only these services (none selected counts every service)'
                values={AUDIT_EVENT_SERVICES}
                selected={draft.services}
                label={(service) => service}
                onToggle={(service) => change({ services: toggleValue(draft.services, service) })}
            />
            <label className='insight-check'>
                <input
                    type='checkbox'
                    checked={draft.enabled}
                    onChange={(event) => change({ enabled: event.target.checked })}
                />
                Rule is enabled
            </label>
            {error && (
                <p role='alert' className='audit-rule-error'>
                    {error}
                </p>
            )}
            <div className='audit-rule-actions'>
                <Button type='submit' size='sm' disabled={busy}>
                    {busy ? 'Saving…' : submitLabel}
                </Button>
                <Button type='button' size='sm' variant='ghost' disabled={busy} onClick={onCancel}>
                    Cancel
                </Button>
            </div>
        </form>
    )
}
