'use client'

import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { NumberStepper } from '@/components/ui/number-stepper'
import type { AgentSettingsKey } from '@/lib/native/agent-settings'
import { isEditable, lockedNotice, patchFor, sourceLabel, type SettingField } from './agent-settings-model'

/** What every row of a key needs. */
export interface SettingRowProps {
    readonly entry: AgentSettingsKey
    readonly field: SettingField
    readonly busy: boolean
    /** Reasons the agent gave for refusing the key in the last change. */
    readonly errors: readonly string[]
    apply(patch: Readonly<Record<string, unknown>>): Promise<boolean>
}

function Caption({ entry, field, errors }: Pick<SettingRowProps, 'entry' | 'field' | 'errors'>): ReactNode {
    const locked = lockedNotice(entry)
    return (
        <>
            <span className='text-xs text-muted-foreground' data-source={entry.source}>
                {sourceLabel(entry.source)}
            </span>
            {field.hint && <span className='block text-xs text-muted-foreground'>{field.hint}</span>}
            {locked && (
                <span className='block text-xs text-muted-foreground' data-locked='true'>
                    {locked}
                </span>
            )}
            {entry.restartRequired && (
                <span className='block text-xs text-muted-foreground'>Takes effect after the collector restarts.</span>
            )}
            {errors.map((reason) => (
                <span key={reason} className='block text-xs text-destructive' role='alert'>
                    {reason}
                </span>
            ))}
        </>
    )
}

/**
 * A switch of the settings. A key that `config.toml`, the environment or a command line switch pins is shown
 * as it is and cannot be changed here.
 */
export function ToggleRow({ entry, field, busy, errors, apply }: SettingRowProps) {
    const on = entry.effective === true
    const editable = isEditable(entry)
    return (
        <div className='grid gap-1'>
            <label className='flex items-start gap-2 text-sm'>
                <input
                    type='checkbox'
                    className='mt-1 accent-primary'
                    checked={on}
                    disabled={busy || !editable}
                    onChange={(event) => void apply(patchFor(entry.key, event.target.checked))}
                />
                <span>{field.label}</span>
            </label>
            <div className='pl-6'>
                <Caption entry={entry} field={field} errors={errors} />
                {on && field.warning && (
                    <span className='block text-xs text-amber-600 dark:text-amber-400' data-warning='true'>
                        {field.warning}
                    </span>
                )}
            </div>
        </div>
    )
}

/** A number of seconds inside the limits the agent reports for the key. */
export function SecondsRow({ entry, field, busy, errors, apply }: SettingRowProps) {
    return (
        <BoundedNumberRow
            entry={entry}
            field={field}
            busy={busy}
            errors={errors}
            apply={apply}
            suffix='s'
            unit='seconds'
        />
    )
}

/** A size in megabytes inside the limits the agent reports for the key. */
export function MegabytesRow({ entry, field, busy, errors, apply }: SettingRowProps) {
    return (
        <BoundedNumberRow entry={entry} field={field} busy={busy} errors={errors} apply={apply} suffix='MB' unit='MB' />
    )
}

function BoundedNumberRow({
    entry,
    field,
    busy,
    errors,
    apply,
    suffix,
    unit,
}: SettingRowProps & { suffix: string; unit: string }) {
    const { bounds } = entry
    const value = typeof entry.effective === 'number' ? entry.effective : bounds?.default
    const editable = isEditable(entry)
    if (!bounds || value === undefined) return null
    return (
        <div className='grid gap-1'>
            <div className='flex flex-wrap items-center justify-between gap-2 text-sm'>
                <span>{field.label}</span>
                <div className='flex items-center gap-2'>
                    {editable && entry.source === 'overlay' && (
                        <Button
                            type='button'
                            variant='ghost'
                            size='sm'
                            disabled={busy}
                            onClick={() => void apply(patchFor(entry.key, null))}
                        >
                            Use default
                        </Button>
                    )}
                    <NumberStepper
                        label={field.label}
                        value={value}
                        min={bounds.min}
                        max={bounds.max}
                        suffix={suffix}
                        disabled={busy || !editable}
                        onChange={(next) => void apply(patchFor(entry.key, next))}
                    />
                </div>
            </div>
            <Caption entry={entry} field={field} errors={errors} />
            <span className='block text-xs text-muted-foreground'>
                Between {bounds.min} and {bounds.max} {unit}, {bounds.default} by default.
            </span>
        </div>
    )
}

/** A key this page only reports, with the source of its value. */
export function ReportRow({ entry, field, errors }: SettingRowProps) {
    return (
        <div className='grid gap-1 text-sm'>
            <div className='flex items-center justify-between gap-2'>
                <span>{field.label}</span>
                <b>{entry.effective === true ? 'On' : 'Off'}</b>
            </div>
            <Caption entry={entry} field={field} errors={errors} />
        </div>
    )
}
