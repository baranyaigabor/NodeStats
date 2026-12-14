'use client'

import { useEffect, useState } from 'react'
import type { EnergyTariff, EnergyTariffInput } from '@fullstack-starter/shared'
import { Button } from '@/components/ui/button'
import { createTariff, deleteTariff, readTariffs, updateTariff } from '@/components/monitor/energy-api'
import { defaultTariffForm, formatCost, tariffToFormValues } from '@/components/monitor/energy-format'
import { EnergyTariffForm } from './EnergyTariffForm'

const LOAD_FAILURE = 'Could not load the electricity prices.'
const SAVE_FAILURE = 'Could not save the electricity price.'
const REMOVE_FAILURE = 'Could not remove the electricity price.'

interface TariffListState {
    tariffs?: EnergyTariff[]
    error: string
}

function browserTimeZone(): string {
    return Intl.DateTimeFormat().resolvedOptions().timeZone
}

function messageOf(cause: unknown, fallback: string): string {
    return cause instanceof Error && cause.message ? cause.message : fallback
}

function useTariffs() {
    const [state, setState] = useState<TariffListState>({ error: '' })
    const [attempt, setAttempt] = useState(0)

    useEffect(() => {
        const controller = new AbortController()
        readTariffs(controller.signal)
            .then((tariffs) => setState({ tariffs, error: '' }))
            .catch((cause) => {
                if (!controller.signal.aborted)
                    setState((previous) => ({ ...previous, error: messageOf(cause, LOAD_FAILURE) }))
            })
        return () => controller.abort()
    }, [attempt])

    return { ...state, reload: () => setAttempt((previous) => previous + 1) }
}

function describeTariff(tariff: EnergyTariff): string {
    const { effectiveDate } = tariffToFormValues(tariff)
    const price = formatCost(tariff.pricePerKwh, tariff.currency)
    return `From ${effectiveDate} · ${price} per kWh · ${tariff.billingTimeZone}`
}

function TariffRow({
    tariff,
    confirming,
    disabled,
    onEdit,
    onAskRemove,
    onRemove,
    onKeep,
}: {
    tariff: EnergyTariff
    confirming: boolean
    disabled: boolean
    onEdit: () => void
    onAskRemove: () => void
    onRemove: () => void
    onKeep: () => void
}) {
    return (
        <li className='flex flex-wrap items-center justify-between gap-2 p-3 text-sm'>
            <span>{describeTariff(tariff)}</span>
            <span className='flex gap-2'>
                {confirming ? (
                    <>
                        <Button size='sm' type='button' variant='destructive' disabled={disabled} onClick={onRemove}>
                            Confirm removal
                        </Button>
                        <Button size='sm' type='button' variant='ghost' disabled={disabled} onClick={onKeep}>
                            Keep
                        </Button>
                    </>
                ) : (
                    <>
                        <Button size='sm' type='button' variant='outline' disabled={disabled} onClick={onEdit}>
                            Edit
                        </Button>
                        <Button size='sm' type='button' variant='outline' disabled={disabled} onClick={onAskRemove}>
                            Remove
                        </Button>
                    </>
                )}
            </span>
        </li>
    )
}

/**
 * Settings section that lists the account's electricity price periods and lets the owner add, change and remove them.
 * Every period shares one currency and one billing time zone.
 */
export function EnergyTariffs() {
    const { tariffs, error, reload } = useTariffs()
    const [editing, setEditing] = useState<EnergyTariff>()
    const [confirmingId, setConfirmingId] = useState<string>()
    const [busy, setBusy] = useState(false)
    const [requestError, setRequestError] = useState('')
    const [openedAt] = useState(() => Date.now())

    async function run(action: () => Promise<unknown>, failure: string): Promise<boolean> {
        setBusy(true)
        setRequestError('')
        try {
            await action()
            reload()
            return true
        } catch (cause) {
            setRequestError(messageOf(cause, failure))
            return false
        } finally {
            setBusy(false)
        }
    }

    async function save(input: EnergyTariffInput) {
        const target = editing
        const saved = await run(() => (target ? updateTariff(target.id, input) : createTariff(input)), SAVE_FAILURE)
        if (saved) setEditing(undefined)
    }

    async function remove(id: string) {
        const removed = await run(() => deleteTariff(id), REMOVE_FAILURE)
        if (!removed) return
        setConfirmingId(undefined)
        if (editing?.id === id) setEditing(undefined)
    }

    if (!tariffs) {
        return error ? (
            <div className='grid gap-2'>
                <p role='alert' className='text-sm text-destructive'>
                    {error}
                </p>
                <Button className='w-fit' type='button' size='sm' variant='outline' onClick={reload}>
                    Retry
                </Button>
            </div>
        ) : (
            <p role='status' className='text-sm text-muted-foreground'>
                Loading electricity prices…
            </p>
        )
    }

    const initial = editing ? tariffToFormValues(editing) : defaultTariffForm(tariffs, openedAt, browserTimeZone())
    return (
        <section aria-labelledby='energy-tariffs' className='grid gap-3'>
            <h2 id='energy-tariffs' className='font-semibold'>
                Electricity price
            </h2>
            <p className='text-sm text-muted-foreground'>
                Costs are calculated from the energy each node uses and the price valid at that time. Days and months
                are cut in the billing time zone.
            </p>
            {tariffs.length === 0 ? (
                <p className='text-sm'>No tariff set.</p>
            ) : (
                <ul className='divide-y divide-border rounded-md border border-border'>
                    {tariffs.map((tariff) => (
                        <TariffRow
                            key={tariff.id}
                            tariff={tariff}
                            confirming={confirmingId === tariff.id}
                            disabled={busy}
                            onEdit={() => setEditing(tariff)}
                            onAskRemove={() => setConfirmingId(tariff.id)}
                            onRemove={() => void remove(tariff.id)}
                            onKeep={() => setConfirmingId(undefined)}
                        />
                    ))}
                </ul>
            )}
            <EnergyTariffForm
                key={editing?.id ?? `new-${tariffs.length}`}
                initial={initial}
                editing={Boolean(editing)}
                busy={busy}
                error={requestError || error}
                onSubmit={(input) => void save(input)}
                onCancel={() => setEditing(undefined)}
            />
        </section>
    )
}
