'use client'

import { useState } from 'react'
import { SERVER_HOST_ALERT_RULES, type AlertNoDataBehavior, type ServerHostAlertRule } from '@fullstack-starter/shared'
import { saveAlertSettings, useAlertDelivery } from '@/components/desktop/alert-delivery'
import { useSession } from '@/lib/use-session'
import { NoDataSelect } from './NoDataSelect'

/** Names of the host rules as the alert settings show them. */
export const HOST_RULE_LABELS: Record<ServerHostAlertRule, string> = {
    offline: 'Offline',
    cpu: 'CPU',
    gpu: 'GPU',
    memory: 'Memory',
    disk: 'Storage',
    upload: 'Network upload',
    download: 'Network download',
}

/**
 * Lets the account choose what each server evaluated host rule does while its data is missing. The choice is stored
 * with the account alert settings and applies only while the server evaluates the host rules.
 */
export function HostNoDataSettings() {
    const user = useSession().data?.user.id
    const { loaded, settings, serverEvaluation } = useAlertDelivery(user)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    if (!user || !loaded || !settings) return null

    async function change(rule: ServerHostAlertRule, noData: AlertNoDataBehavior) {
        if (!user) return
        setBusy(true)
        setError('')
        try {
            await saveAlertSettings(user, { noData: { [rule]: noData } })
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Could not change the no-data behavior.')
        } finally {
            setBusy(false)
        }
    }

    return (
        <details className='grid gap-3 text-sm'>
            <summary className='cursor-pointer'>When data is missing</summary>
            <p className='mt-2 text-muted-foreground'>
                Choose what each rule does while a host stops reporting its reading.
                {!serverEvaluation && ' This applies after alerts are evaluated on the NodeStats server.'}
            </p>
            <div className='mt-3 grid gap-3 sm:grid-cols-2'>
                {SERVER_HOST_ALERT_RULES.map((rule) => (
                    <NoDataSelect
                        key={rule}
                        label={HOST_RULE_LABELS[rule]}
                        value={settings.noData[rule]}
                        disabled={busy || !serverEvaluation}
                        onChange={(noData) => void change(rule, noData)}
                    />
                ))}
            </div>
            {error && (
                <p role='alert' className='text-sm text-destructive'>
                    {error}
                </p>
            )}
        </details>
    )
}
