'use client'

import { useState } from 'react'
import type { AlertPreferences } from '@fullstack-starter/shared/workspace-panel'
import { isDesktop } from '@/lib/native/platform'
import { saveAlertSettings, useAlertDelivery } from './alert-delivery'
import { serverPreferences } from './alert-routing'

const browserTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone

/** Switch that moves the evaluation and delivery of host alerts from this device to the NodeStats server. */
export function AlertDeliverySource({ user, rules }: { user: string; rules: AlertPreferences }) {
    const { loaded, serverEvaluation } = useAlertDelivery(user)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')

    async function change(enabled: boolean) {
        setBusy(true)
        setError('')
        try {
            await saveAlertSettings(user, {
                serverEvaluation: enabled,
                timeZone: browserTimeZone(),
                ...(enabled && { preferences: serverPreferences(rules) }),
            })
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Could not change where alerts are evaluated.')
        } finally {
            setBusy(false)
        }
    }

    return (
        <section aria-labelledby='alert-source' className='grid gap-3 border-t border-border pt-4'>
            <h2 id='alert-source' className='font-semibold'>
                Alert evaluation
            </h2>
            <label className='flex items-start gap-2 text-sm'>
                <input
                    className='mt-1 accent-primary'
                    type='checkbox'
                    checked={serverEvaluation}
                    disabled={busy || !loaded}
                    onChange={(event) => void change(event.target.checked)}
                />
                Evaluate host and Prometheus alerts on the NodeStats server
            </label>
            <p className='text-sm text-muted-foreground'>
                The server then checks offline, CPU, GPU, RAM, storage and network rules around the clock, even when no
                app is open, and delivers them through your account’s delivery channels.
                {isDesktop
                    ? ' This app stops sending those alerts to channels saved on this device but still shows desktop notifications.'
                    : ' This browser stops sending those alerts to your delivery channels.'}{' '}
                Workload restart alerts always stay on the device. An incident that is already open can be announced
                once more when you switch.
            </p>
            {error && (
                <p role='alert' className='text-sm text-destructive'>
                    {error}
                </p>
            )}
        </section>
    )
}
