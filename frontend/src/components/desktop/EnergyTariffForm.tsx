'use client'

import { useState, type FormEvent, type ReactNode } from 'react'
import type { EnergyTariffInput } from '@fullstack-starter/shared'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { tariffInputFromForm, type TariffFormValues } from '@/components/monitor/energy-format'

const CURRENCY_LIST_ID = 'energy-currencies'
const TIME_ZONE_LIST_ID = 'energy-time-zones'
const MAX_PRICE_FIELD_LENGTH = 16

function Field({ label, children }: { label: string; children: ReactNode }) {
    return (
        <label className='grid min-w-0 gap-1 text-sm'>
            {label}
            {children}
        </label>
    )
}

function supportedValues(key: 'currency' | 'timeZone', extra: readonly string[]): string[] {
    return [...new Set([...extra, ...Intl.supportedValuesOf(key)])]
}

/**
 * Form for one tariff period. The parent remounts it with a new `key` to start from other values.
 * @param initial Values the form starts with.
 * @param editing Whether an existing period is being changed.
 * @param busy Whether a request is in flight.
 * @param error Message of the last failed request.
 * @param onSubmit Receives the validated request body.
 * @param onCancel Called when editing is abandoned.
 */
export function EnergyTariffForm({
    initial,
    editing,
    busy,
    error,
    onSubmit,
    onCancel,
}: {
    initial: TariffFormValues
    editing: boolean
    busy: boolean
    error: string
    onSubmit: (input: EnergyTariffInput) => void
    onCancel: () => void
}) {
    const [values, setValues] = useState(initial)
    const [formError, setFormError] = useState('')
    const change = (field: keyof TariffFormValues) => (event: FormEvent<HTMLInputElement>) => {
        const { value } = event.currentTarget
        setValues((previous) => ({ ...previous, [field]: value }))
    }

    function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault()
        const result = tariffInputFromForm(values)
        setFormError(result.ok ? '' : result.error)
        if (result.ok) onSubmit(result.value)
    }

    const message = formError || error
    return (
        <form autoComplete='off' onSubmit={submit}>
            <fieldset disabled={busy} className='grid gap-3 border-t border-border pt-3'>
                <div className='grid gap-3 sm:grid-cols-2'>
                    <Field label='Valid from (start of day)'>
                        <Input type='date' value={values.effectiveDate} onChange={change('effectiveDate')} required />
                    </Field>
                    <Field label={`Price per kWh (${values.currency.trim().toUpperCase() || 'currency'})`}>
                        <Input
                            inputMode='decimal'
                            maxLength={MAX_PRICE_FIELD_LENGTH}
                            value={values.pricePerKwh}
                            onChange={change('pricePerKwh')}
                            required
                        />
                    </Field>
                    <Field label='Currency'>
                        <Input
                            list={CURRENCY_LIST_ID}
                            maxLength={3}
                            autoCapitalize='characters'
                            spellCheck={false}
                            value={values.currency}
                            onChange={change('currency')}
                            required
                        />
                    </Field>
                    <Field label='Billing time zone'>
                        <Input
                            list={TIME_ZONE_LIST_ID}
                            spellCheck={false}
                            value={values.billingTimeZone}
                            onChange={change('billingTimeZone')}
                            required
                        />
                    </Field>
                </div>
                <datalist id={CURRENCY_LIST_ID}>
                    {supportedValues('currency', []).map((code) => (
                        <option key={code} value={code} />
                    ))}
                </datalist>
                <datalist id={TIME_ZONE_LIST_ID}>
                    {supportedValues('timeZone', ['UTC']).map((zone) => (
                        <option key={zone} value={zone} />
                    ))}
                </datalist>
                {message && (
                    <p role='alert' className='text-sm text-destructive'>
                        {message}
                    </p>
                )}
                <div className='flex flex-wrap gap-2'>
                    <Button size='sm' type='submit'>
                        {busy ? 'Saving…' : editing ? 'Save changes' : 'Add price period'}
                    </Button>
                    {editing && (
                        <Button size='sm' type='button' variant='ghost' onClick={onCancel}>
                            Cancel
                        </Button>
                    )}
                </div>
            </fieldset>
        </form>
    )
}
