'use client'

import type { AlertNoDataBehavior } from '@fullstack-starter/shared'
import { Combobox } from '@/components/ui/combobox'

/** Choices of the no-data policy with the wording the rule editors share. */
export const NO_DATA_OPTIONS: readonly { value: AlertNoDataBehavior; label: string }[] = [
    { value: 'keep', label: 'Keep the current state' },
    { value: 'resolve', label: 'Treat as healthy' },
    { value: 'fire', label: 'Treat as a breach' },
]

/**
 * Selector of what a rule does while its data is missing.
 * @param props.label Visible label that names the rule or the situation.
 * @param props.value Current policy.
 * @param props.onChange Called with the chosen policy.
 * @param props.disabled Locks the selector while a change is saved or the rule does not apply.
 */
export function NoDataSelect({
    label,
    value,
    onChange,
    disabled,
}: {
    label: string
    value: AlertNoDataBehavior
    onChange: (value: AlertNoDataBehavior) => void
    disabled?: boolean
}) {
    return <Combobox label={label} value={value} options={NO_DATA_OPTIONS} onChange={onChange} disabled={disabled} />
}
