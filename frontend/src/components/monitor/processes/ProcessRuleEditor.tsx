'use client'

import { useState } from 'react'
import { WATCHED_PROCESS_NAME_MAX_LEN, type ProcessRule, type ProcessRuleKind } from '@fullstack-starter/shared'
import { Button } from '@/components/ui/button'
import { NoDataSelect } from '@/components/monitor/anomaly/NoDataSelect'
import { saveProcessRule } from './process-rule-client'
import {
    CPU_CORE_NOTE,
    PROCESS_NAME_PRIVACY_NOTE,
    PROCESS_RULE_KIND_OPTIONS,
    currentValuesText,
    needsNotRunningConfirmation,
    payloadOf,
    restartInstanceWarning,
    thresholdUnitLabel,
    validateProcessRuleDraft,
    withKind,
    type MemoryUnit,
    type ProcessRuleDraft,
    type ProcessRuleErrors,
    type ProcessSeed,
} from './process-rule-model'

const FIELD_CLASS = 'h-8 min-w-0 rounded-md border border-border bg-background px-2 text-sm disabled:opacity-60'

/** A node the rule can watch. */
export interface ProcessRuleNode {
    readonly id: string
    readonly name: string
}

export interface ProcessRuleEditorProps {
    /** Nodes of the account the rule can be placed on. */
    readonly nodes: readonly ProcessRuleNode[]
    /** Rule to change. Null creates a new rule. */
    readonly rule?: ProcessRule | null
    /** Starting values of the form. */
    readonly initial: ProcessRuleDraft
    /** Current values of the process, shown as context. Its instance count drives the warnings. */
    readonly current?: Pick<ProcessSeed, 'cpu' | 'memory' | 'instances'>
    readonly onSaved: (rule: ProcessRule) => void
    readonly onCancel: () => void
}

/**
 * Form of a process alert rule. The model checks the values the same way the server does, so most mistakes are shown
 * before a request is sent. The editor shows the notes the user needs for the chosen kind, always including the
 * privacy note on the process name.
 */
export function ProcessRuleEditor({ nodes, rule = null, initial, current, onSaved, onCancel }: ProcessRuleEditorProps) {
    const [draft, setDraft] = useState<ProcessRuleDraft>(initial)
    const [errors, setErrors] = useState<ProcessRuleErrors>({})
    const [busy, setBusy] = useState(false)
    const [saveError, setSaveError] = useState('')

    const context = { seenAt: rule?.seenAt ?? null, instances: current?.instances ?? null }
    const currentText = current ? currentValuesText(current) : ''
    const update = (patch: Partial<ProcessRuleDraft>) => setDraft((prev) => ({ ...prev, ...patch }))
    const unit = thresholdUnitLabel(draft.kind, draft.memoryUnit)
    const showConfirm = needsNotRunningConfirmation(draft.kind, context)
    const instanceWarning = restartInstanceWarning(draft.kind, current?.instances)
    const nodeOptions = nodes.some((node) => node.id === draft.nodeId)
        ? nodes
        : [{ id: draft.nodeId, name: 'Unknown node' }, ...nodes]

    async function submit() {
        const problems = validateProcessRuleDraft(draft, context)
        setErrors(problems)
        setSaveError('')
        if (Object.keys(problems).length > 0) return
        setBusy(true)
        try {
            onSaved(await saveProcessRule(rule?.id ?? null, payloadOf(draft)))
        } catch (error) {
            setSaveError(error instanceof Error ? error.message : 'The rule could not be saved.')
        } finally {
            setBusy(false)
        }
    }

    return (
        <section
            aria-labelledby='process-rule-editor-title'
            className='grid gap-3 rounded-xl border border-border bg-card p-4 text-sm'
        >
            <h2 id='process-rule-editor-title' className='font-semibold'>
                {rule ? 'Edit process alert' : 'New process alert'}
            </h2>
            {currentText && (
                <p className='text-xs text-muted-foreground' data-testid='process-current-values'>
                    Now: {currentText}
                </p>
            )}

            <div className='grid gap-3 sm:grid-cols-2'>
                <label className='grid gap-1'>
                    <span>Rule</span>
                    <select
                        className={FIELD_CLASS}
                        value={draft.kind}
                        disabled={busy}
                        onChange={(event) => setDraft((prev) => withKind(prev, event.target.value as ProcessRuleKind))}
                    >
                        {PROCESS_RULE_KIND_OPTIONS.map((option) => (
                            <option key={option.value} value={option.value}>
                                {option.label}
                            </option>
                        ))}
                    </select>
                    <span className='text-xs text-muted-foreground'>
                        {PROCESS_RULE_KIND_OPTIONS.find((option) => option.value === draft.kind)?.hint}
                    </span>
                </label>

                <label className='grid gap-1'>
                    <span>Node</span>
                    <select
                        className={FIELD_CLASS}
                        value={draft.nodeId}
                        disabled={busy || rule !== null}
                        onChange={(event) => update({ nodeId: event.target.value })}
                    >
                        {nodeOptions.map((node) => (
                            <option key={node.id} value={node.id}>
                                {node.name}
                            </option>
                        ))}
                    </select>
                    {errors.nodeId && <span className='text-xs text-destructive'>{errors.nodeId}</span>}
                </label>

                <label className='grid gap-1'>
                    <span>Process name</span>
                    <input
                        className={FIELD_CLASS}
                        value={draft.processName}
                        maxLength={WATCHED_PROCESS_NAME_MAX_LEN}
                        disabled={busy}
                        onChange={(event) => update({ processName: event.target.value })}
                    />
                    <span className='text-xs text-muted-foreground'>
                        Matched exactly against the process name or app name on the node.
                    </span>
                    {errors.processName && <span className='text-xs text-destructive'>{errors.processName}</span>}
                </label>

                {draft.kind !== 'notRunning' && (
                    <label className='grid gap-1'>
                        <span>Threshold{unit ? ` (${unit})` : ''}</span>
                        <div className='flex gap-2'>
                            <input
                                className={`${FIELD_CLASS} w-full`}
                                type='number'
                                inputMode='decimal'
                                step={draft.kind === 'memoryAbove' ? 'any' : 1}
                                value={draft.thresholdValue}
                                disabled={busy}
                                onChange={(event) => update({ thresholdValue: Number(event.target.value) })}
                            />
                            {draft.kind === 'memoryAbove' && (
                                <select
                                    aria-label='Memory unit'
                                    className={FIELD_CLASS}
                                    value={draft.memoryUnit}
                                    disabled={busy}
                                    onChange={(event) => update({ memoryUnit: event.target.value as MemoryUnit })}
                                >
                                    <option value='MB'>MB</option>
                                    <option value='GB'>GB</option>
                                </select>
                            )}
                        </div>
                        {errors.threshold && <span className='text-xs text-destructive'>{errors.threshold}</span>}
                    </label>
                )}

                <label className='grid gap-1'>
                    <span>
                        {draft.kind === 'restarting'
                            ? 'Window (minutes)'
                            : draft.kind === 'notRunning'
                              ? 'Missing for (minutes)'
                              : 'Sustained for (minutes)'}
                    </span>
                    <input
                        className={FIELD_CLASS}
                        type='number'
                        min={1}
                        max={1440}
                        step={1}
                        value={draft.durationMinutes}
                        disabled={busy}
                        onChange={(event) => update({ durationMinutes: Number(event.target.value) })}
                    />
                    {errors.durationMinutes && (
                        <span className='text-xs text-destructive'>{errors.durationMinutes}</span>
                    )}
                </label>

                <div className='grid gap-1'>
                    <NoDataSelect
                        label='When the process data is missing'
                        value={draft.noData}
                        disabled={busy}
                        onChange={(noData) => update({ noData })}
                    />
                </div>
            </div>

            {draft.kind === 'cpuAbove' && (
                <p className='rounded-md bg-muted/40 px-3 py-2 text-xs' data-testid='process-cpu-note'>
                    {CPU_CORE_NOTE}
                </p>
            )}
            {instanceWarning && (
                <p role='alert' className='rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs'>
                    {instanceWarning}
                </p>
            )}
            {showConfirm && (
                <label className='flex items-start gap-2 rounded-md border border-border px-3 py-2 text-xs'>
                    <input
                        className='mt-0.5 accent-primary'
                        type='checkbox'
                        checked={draft.confirmed}
                        disabled={busy}
                        onChange={(event) => update({ confirmed: event.target.checked })}
                    />
                    <span>
                        This process has not been seen on the node yet. I checked the name, and an alert is right even
                        if it has not run so far.
                    </span>
                </label>
            )}
            {errors.confirmed && <p className='text-xs text-destructive'>{errors.confirmed}</p>}

            <p className='rounded-md border border-border px-3 py-2 text-xs text-muted-foreground'>
                {PROCESS_NAME_PRIVACY_NOTE}
            </p>

            <div className='flex flex-wrap items-center gap-4'>
                <label className='flex items-center gap-2'>
                    <input
                        className='accent-primary'
                        type='checkbox'
                        checked={draft.enabled}
                        disabled={busy}
                        onChange={(event) => update({ enabled: event.target.checked })}
                    />
                    Enabled
                </label>
            </div>

            {saveError && (
                <p role='alert' className='text-sm text-destructive'>
                    {saveError}
                </p>
            )}
            <div className='flex flex-wrap gap-2'>
                <Button type='button' disabled={busy} onClick={() => void submit()}>
                    {busy ? 'Saving…' : rule ? 'Save rule' : 'Create rule'}
                </Button>
                <Button type='button' variant='outline' disabled={busy} onClick={onCancel}>
                    Cancel
                </Button>
            </div>
        </section>
    )
}
