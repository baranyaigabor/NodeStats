'use client'

import Link from 'next/link'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Combobox } from '@/components/ui/combobox'
import { NumberStepper } from '@/components/ui/number-stepper'
import { workspaceHref } from '@/lib/auth-redirect'
import type { AlertPreferences } from '@fullstack-starter/shared/workspace-panel'
import { acknowledge, previewRules, useAlertInbox } from './alert-inbox'

export function AlertSettings({
    user,
    rules,
    save,
    nodes,
}: {
    user?: string
    rules: AlertPreferences
    save: (rules: AlertPreferences) => void
    nodes: { id: string; name: string }[]
}) {
    const inbox = useAlertInbox(user)
    const [selected, setSelected] = useState('')
    const host = nodes.some((n) => n.id === selected) ? selected : (nodes[0]?.id ?? '')
    const [preview, setPreview] = useState<{ key: string; result: ReturnType<typeof previewRules> }>()
    const previewKey = JSON.stringify([user, host, rules])
    const result = preview?.key === previewKey ? preview.result : null
    const steps = [
        ['durationSeconds', 'Utilization and disk duration', 1, 3600, ' s'],
        ['offlineSeconds', 'Confirmed offline duration', 1, 3600, ' s'],
        ['diskThreshold', 'Reported disk usage threshold', 50, 100, '%'],
        ['restartCount', 'Observed stop/start cycles', 2, 20, ''],
        ['restartMinutes', 'Stop/start observation window', 1, 60, ' min'],
        ['cooldownMinutes', 'Minimum time between notifications for the same host and rule', 0, 1440, ' min'],
    ] as const
    return (
        <>
            {(
                [
                    ['disk', 'Alert on reported disk usage'],
                    ['restarts', 'Alert on repeated workload stop/start cycles'],
                    ['recovery', 'Notify on recovery'],
                ] as const
            ).map(([key, label]) => (
                <label key={key} className='flex items-center gap-2 text-sm'>
                    <input
                        className='accent-primary'
                        type='checkbox'
                        checked={rules[key]}
                        onChange={(e) => save({ ...rules, [key]: e.target.checked })}
                    />
                    {label}
                </label>
            ))}
            <p className='text-sm text-muted-foreground'>
                Stop/start cycles require consecutive observations of the same workload running, stopped and running
                again. Restart counters are unavailable. Disk rules use the disk usage reading shown in the quick panel.
            </p>
            <div className='grid gap-3 sm:grid-cols-2'>
                {steps.map(([key, label, min, max, suffix]) => (
                    <NumberStepper
                        key={key}
                        label={label}
                        min={min}
                        max={max}
                        suffix={suffix}
                        value={rules[key]}
                        disabled={
                            key === 'diskThreshold'
                                ? !rules.disk
                                : key === 'restartCount' || key === 'restartMinutes'
                                  ? !rules.restarts
                                  : key === 'offlineSeconds'
                                    ? !rules.offline
                                    : false
                        }
                        onChange={(v) => save({ ...rules, [key]: v })}
                    />
                ))}
            </div>
            <details>
                <summary className='cursor-pointer font-medium'>Quiet hours and maintenance</summary>
                <p className='my-2 text-sm text-muted-foreground'>
                    Use local time. Set both ends of a window to silence notifications while continuing to record
                    alerts.
                </p>
                <div className='grid gap-3 sm:grid-cols-2'>
                    {(
                        [
                            ['quietStart', 'Daily quiet hours start', 'time'],
                            ['quietEnd', 'Daily quiet hours end', 'time'],
                            ['maintenanceStart', 'Maintenance starts', 'datetime-local'],
                            ['maintenanceEnd', 'Maintenance ends', 'datetime-local'],
                        ] as const
                    ).map(([key, label, type]) => (
                        <label key={key} className='grid gap-1 text-sm'>
                            {label}
                            <input
                                className='outline-btn'
                                type={type}
                                value={rules[key]}
                                onChange={(e) => save({ ...rules, [key]: e.target.value })}
                            />
                        </label>
                    ))}
                </div>
                {rules.maintenanceStart && rules.maintenanceEnd && rules.maintenanceEnd <= rules.maintenanceStart && (
                    <p role='alert'>Maintenance must end after it starts.</p>
                )}
            </details>
            <details>
                <summary className='cursor-pointer font-medium'>Preview rules on recent observations</summary>
                <p className='my-2 text-sm text-muted-foreground'>
                    Replay up to 300 observations per host collected while this workspace was open. The preview covers
                    utilization, disk and availability where readings exist. Workload transitions are evaluated live.
                </p>
                {nodes.length > 0 && (
                    <Combobox
                        label='Preview host'
                        value={host}
                        options={nodes.map((n) => ({ label: n.name, value: n.id }))}
                        onChange={setSelected}
                    />
                )}
                <Button
                    className='my-2'
                    variant='outline'
                    disabled={!host}
                    onClick={() => setPreview({ key: previewKey, result: previewRules(user, rules, host) })}
                >
                    Run preview
                </Button>
                {result && (
                    <div role='status' className='text-sm'>
                        {result.count ? (
                            <>
                                <p>
                                    {result.count} observations from {new Date(result.start!).toLocaleTimeString()} to{' '}
                                    {new Date(result.end!).toLocaleTimeString()}.{' '}
                                    {result.events.filter((e) => e.status === 'firing').length} firing alerts.
                                </p>
                                <p>Available inputs: {result.available.join(', ') || 'None'}.</p>
                                <ul>
                                    {result.events.slice(-20).map((e) => (
                                        <li key={JSON.stringify([e.at, e.rule, e.status])}>
                                            {new Date(e.at).toLocaleTimeString()} · {e.title} · {e.body}
                                        </li>
                                    ))}
                                </ul>
                            </>
                        ) : (
                            'No observations available for this host.'
                        )}
                    </div>
                )}
            </details>
            <section aria-label='Alert inbox' className='grid gap-2 border-t border-border pt-3'>
                <h2 className='font-semibold'>Alert inbox</h2>
                {!inbox.length && <p className='text-sm text-muted-foreground'>No alerts recorded on this device.</p>}
                <ul className='divide-y divide-border'>
                    {[...inbox].reverse().map((incident) => (
                        <li
                            key={JSON.stringify([incident.id, incident.rule, incident.opened])}
                            className='grid gap-1 py-2 text-sm'
                        >
                            <span>
                                <strong>{incident.status === 'firing' ? 'Firing' : 'Resolved'}</strong> ·{' '}
                                {incident.title} ·{' '}
                                <Link
                                    className='text-primary underline'
                                    href={workspaceHref(user) + '?node=' + encodeURIComponent(incident.id)}
                                >
                                    {incident.name}
                                </Link>
                            </span>
                            <span>{incident.body}</span>
                            <span className='text-muted-foreground'>
                                Opened {new Date(incident.opened).toLocaleString()}
                                {incident.resolved && ' · Closed ' + new Date(incident.resolved).toLocaleString()}
                            </span>
                            {incident.resolution && <span>{incident.resolution}</span>}
                            {incident.acknowledged ? (
                                <span>Acknowledged {new Date(incident.acknowledged).toLocaleString()}</span>
                            ) : (
                                <Button
                                    variant='outline'
                                    size='sm'
                                    className='w-fit'
                                    onClick={() => void acknowledge(user, incident)}
                                >
                                    Acknowledge
                                </Button>
                            )}
                        </li>
                    ))}
                </ul>
            </section>
        </>
    )
}
