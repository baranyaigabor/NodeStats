'use client'

import { useCallback, useEffect, useRef, useState, type SubmitEvent } from 'react'
import { LuBell, LuPencil, LuPlus } from 'react-icons/lu'
import { DEFAULT_PROMETHEUS_ALERT_NO_DATA } from '@fullstack-starter/shared'
import {
    parsePrometheusAlertRule,
    type PrometheusAlert,
    type PrometheusAlertRequest,
    type PrometheusAlertRule,
    type PrometheusAlertState,
} from '@fullstack-starter/shared/prometheus-alerts'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Combobox } from '@/components/ui/combobox'
import { Input } from '@/components/ui/input'
import { NoDataSelect } from './anomaly/NoDataSelect'
import { isDesktop } from '@/lib/native/platform'
import { useSession } from '@/lib/use-session'
import { monitor } from './data'
import type { PrometheusConnection } from './prometheus-transport'

const comparisons = [
    { value: 'above', label: 'Above threshold' },
    { value: 'below', label: 'Below threshold' },
] as const

const states: Record<PrometheusAlertState, { label: string; className: string }> = {
    waiting: { label: 'Waiting for first check', className: 'text-muted-foreground' },
    normal: { label: 'Normal', className: 'text-[#63e0a2]' },
    pending: { label: 'Pending', className: 'text-[#ebc185]' },
    firing: { label: 'Firing', className: 'text-destructive' },
    'no-data': { label: 'No data', className: 'text-muted-foreground' },
    error: { label: 'Query error', className: 'text-destructive' },
}

type Act =
    | { action: 'list' }
    | { action: 'create'; rule: PrometheusAlertRule }
    | { action: 'update'; id: string; rule: PrometheusAlertRule }
    | { action: 'delete'; id: string }

type Draft = {
    id?: string
    name: string
    expression: string
    comparison: PrometheusAlertRule['comparison']
    threshold: string
    duration: string
    noData?: PrometheusAlertRule['noData']
}

const timeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

function formatError(error: unknown) {
    return error instanceof Error
        ? error.message.replace(/^Error invoking remote method '[^']+': Error: /, '')
        : 'Could not load Prometheus alerts.'
}

function emptyDraft(expression?: string): Draft {
    return { name: '', expression: expression || 'max(up)', comparison: 'above', threshold: '', duration: '120' }
}

function editDraft(alert: PrometheusAlert): Draft {
    return {
        id: alert.id,
        name: alert.name,
        expression: alert.expression,
        comparison: alert.comparison,
        threshold: String(alert.threshold),
        duration: String(alert.durationSeconds),
        ...(alert.noData && { noData: alert.noData }),
    }
}

function AlertWorkspace({
    connection,
    account,
    expression,
}: {
    connection: PrometheusConnection
    account: string | null
    expression?: string
}) {
    const [alerts, setAlerts] = useState<PrometheusAlert[]>()
    const [draft, setDraft] = useState<Draft>()
    const [deleting, setDeleting] = useState<string>()
    const [busy, setBusy] = useState(false)
    const [loadError, setLoadError] = useState('')
    const [actionError, setActionError] = useState('')
    const generation = useRef(0)
    const mutation = useRef(false)
    const mounted = useRef(false)
    const endpoint = connection.kind === 'direct' ? connection.endpoint : undefined
    const managed = endpoint === undefined

    const request = useCallback(
        async (input: Act, signal?: AbortSignal): Promise<PrometheusAlert[] | PrometheusAlert | null> => {
            if (endpoint !== undefined) {
                const ipc = window.nodeStatsDesktop?.prometheusAlerts
                if (!ipc) throw new Error('Update the NodeStats desktop app to use Prometheus alerts.')
                const request: PrometheusAlertRequest = { account, endpoint, ...input }
                return ipc(request)
            }
            const base = '/prometheus/alerts'
            if (input.action === 'list') return monitor<PrometheusAlert[]>(base, 'GET', undefined, signal)
            if (input.action === 'create') return monitor<PrometheusAlert>(base, 'POST', input.rule, signal)
            if (input.action === 'update')
                return monitor<PrometheusAlert>(base + '/' + input.id, 'PATCH', input.rule, signal)
            await monitor(base + '/' + input.id, 'DELETE', undefined, signal)
            return null
        },
        [account, endpoint],
    )

    useEffect(() => {
        mounted.current = true
        const controller = new AbortController()
        let timer: ReturnType<typeof setTimeout>
        async function refresh() {
            if (!mutation.current && !document.hidden) {
                const current = generation.current
                try {
                    const list = await request({ action: 'list' }, controller.signal)
                    if (
                        Array.isArray(list) &&
                        !controller.signal.aborted &&
                        generation.current === current &&
                        !mutation.current
                    ) {
                        setAlerts(list)
                        setLoadError('')
                    }
                } catch (error) {
                    if (!controller.signal.aborted && generation.current === current && !mutation.current)
                        setLoadError(formatError(error))
                }
            }
            if (!controller.signal.aborted) timer = setTimeout(() => void refresh(), 5000)
        }
        void refresh()
        return () => {
            mounted.current = false
            controller.abort()
            clearTimeout(timer)
        }
    }, [request])

    async function mutate(input: Exclude<Act, { action: 'list' }>) {
        if (mutation.current) return
        mutation.current = true
        generation.current++
        setBusy(true)
        setActionError('')
        try {
            const result = await request(input)
            if (mounted.current) {
                setAlerts((previous) => {
                    if (Array.isArray(result)) return result
                    if (input.action === 'delete') return previous?.filter(({ id }) => id !== input.id)
                    if (!result) return previous
                    return [...(previous ?? []).filter(({ id }) => id !== result.id), result].sort(
                        (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
                    )
                })
                setDraft(undefined)
                setDeleting(undefined)
                setLoadError('')
            }
        } catch (error) {
            if (mounted.current) setActionError(formatError(error))
        } finally {
            mutation.current = false
            if (mounted.current) setBusy(false)
        }
    }

    function submit(event: SubmitEvent<HTMLFormElement>) {
        event.preventDefault()
        if (!draft) return
        let rule: PrometheusAlertRule
        try {
            rule = parsePrometheusAlertRule({
                ...draft,
                threshold: draft.threshold.trim() ? Number(draft.threshold) : NaN,
                durationSeconds: draft.duration.trim() ? Number(draft.duration) : NaN,
            })
        } catch (error) {
            setActionError(formatError(error))
            return
        }
        void mutate(draft.id ? { action: 'update', id: draft.id, rule } : { action: 'create', rule })
    }

    return (
        <Card>
            <CardContent className='grid gap-4'>
                <header className='flex flex-wrap items-start justify-between gap-3'>
                    <div className='grid gap-1'>
                        <h2 className='flex items-center gap-2 text-base font-semibold'>
                            <LuBell className='size-4 text-primary' aria-hidden='true' />
                            Prometheus alerts
                        </h2>
                        <p className='text-sm text-muted-foreground'>
                            {managed
                                ? 'The server evaluates rules every 30 seconds. Review alert states here.'
                                : 'NodeStats evaluates rules while the desktop app is running and shows a notification when a rule fires.'}
                        </p>
                    </div>
                    {!draft && (
                        <Button
                            type='button'
                            variant='outline'
                            disabled={busy}
                            onClick={() => {
                                setActionError('')
                                setDraft(emptyDraft(expression))
                            }}
                        >
                            <LuPlus aria-hidden='true' /> New alert
                        </Button>
                    )}
                </header>
                {loadError && (
                    <p className='inline-error' role='alert'>
                        {loadError}
                    </p>
                )}
                {actionError && (
                    <p className='inline-error' role='alert'>
                        {actionError}
                    </p>
                )}
                {draft && (
                    <form className='grid gap-3 rounded-lg border border-border bg-background p-3' onSubmit={submit}>
                        <label className='grid gap-2 text-sm'>
                            Alert name
                            <Input
                                value={draft.name}
                                onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                                disabled={busy}
                                maxLength={80}
                                required
                            />
                        </label>
                        <label className='grid min-w-0 gap-2 text-sm'>
                            PromQL expression
                            <Input
                                className='font-mono'
                                value={draft.expression}
                                onChange={(event) => setDraft({ ...draft, expression: event.target.value })}
                                disabled={busy}
                                maxLength={2048}
                                required
                            />
                            <span className='text-xs text-muted-foreground'>
                                Use an expression that returns one numeric sample. Aggregate multiple series with a
                                function such as <code>max</code> or <code>sum</code>.
                            </span>
                        </label>
                        <div className='grid grid-cols-1 items-end gap-3 sm:grid-cols-3'>
                            <Combobox
                                label='Comparison'
                                value={draft.comparison}
                                options={comparisons}
                                onChange={(comparison) => setDraft({ ...draft, comparison })}
                                disabled={busy}
                            />
                            <label className='grid gap-2 text-sm'>
                                Threshold
                                <Input
                                    type='number'
                                    step='any'
                                    className='h-10'
                                    value={draft.threshold}
                                    onChange={(event) => setDraft({ ...draft, threshold: event.target.value })}
                                    disabled={busy}
                                    required
                                />
                            </label>
                            <label className='grid gap-2 text-sm'>
                                Sustained for (seconds)
                                <Input
                                    type='number'
                                    min={0}
                                    max={86400}
                                    className='h-10'
                                    value={draft.duration}
                                    onChange={(event) => setDraft({ ...draft, duration: event.target.value })}
                                    disabled={busy}
                                    required
                                />
                            </label>
                        </div>
                        <NoDataSelect
                            label='When the query returns no data'
                            value={draft.noData ?? DEFAULT_PROMETHEUS_ALERT_NO_DATA}
                            onChange={(noData) => setDraft({ ...draft, noData })}
                            disabled={busy}
                        />
                        <div className='flex flex-wrap gap-2'>
                            <Button disabled={busy} type='submit'>
                                Save alert
                            </Button>
                            <Button variant='outline' type='button' disabled={busy} onClick={() => setDraft(undefined)}>
                                Cancel
                            </Button>
                        </div>
                    </form>
                )}
                {!alerts && !loadError && (
                    <p className='text-sm text-muted-foreground' role='status'>
                        Loading alerts…
                    </p>
                )}
                {alerts?.length === 0 && !draft && (
                    <p className='text-sm text-muted-foreground'>No Prometheus alerts for this source.</p>
                )}
                {!!alerts?.length && (
                    <ul className='divide-y divide-border rounded-lg border border-border'>
                        {alerts.map((alert) => {
                            const state = states[alert.state]
                            return (
                                <li key={alert.id} className='flex flex-wrap items-start justify-between gap-3 p-3'>
                                    <div className='grid min-w-0 flex-1 gap-1'>
                                        <div className='flex flex-wrap items-center gap-2'>
                                            <strong className='break-words font-medium'>{alert.name}</strong>
                                            <span className={'text-xs ' + state.className} aria-live='polite'>
                                                {state.label}
                                            </span>
                                        </div>
                                        <code className='break-all text-xs text-muted-foreground'>
                                            {alert.expression}
                                        </code>
                                        <p className='text-xs text-muted-foreground'>
                                            {alert.comparison === 'above' ? 'Above' : 'Below'} {alert.threshold} for{' '}
                                            {alert.durationSeconds}s
                                            {alert.value !== null && (
                                                <>
                                                    {' '}
                                                    · Last value{' '}
                                                    {alert.value.toLocaleString(undefined, {
                                                        maximumSignificantDigits: 6,
                                                    })}
                                                </>
                                            )}
                                        </p>
                                        {alert.lastFiredAt !== null && (
                                            <p className='text-xs text-muted-foreground'>
                                                Last fired {timeFormat.format(alert.lastFiredAt)}
                                            </p>
                                        )}
                                        {alert.checkedAt !== null && (
                                            <p className='text-xs text-muted-foreground'>
                                                Last checked {timeFormat.format(alert.checkedAt)}
                                            </p>
                                        )}
                                    </div>
                                    {deleting === alert.id ? (
                                        <div className='flex flex-wrap gap-2'>
                                            <Button
                                                variant='destructive'
                                                type='button'
                                                disabled={busy}
                                                onClick={() => void mutate({ action: 'delete', id: alert.id })}
                                            >
                                                Delete alert
                                            </Button>
                                            <Button
                                                variant='outline'
                                                type='button'
                                                disabled={busy}
                                                onClick={() => setDeleting(undefined)}
                                            >
                                                Cancel
                                            </Button>
                                        </div>
                                    ) : (
                                        <div className='flex flex-wrap gap-2'>
                                            <Button
                                                variant='outline'
                                                size='sm'
                                                type='button'
                                                disabled={busy}
                                                onClick={() => {
                                                    setActionError('')
                                                    setDraft(editDraft(alert))
                                                }}
                                            >
                                                <LuPencil aria-hidden='true' /> Edit
                                            </Button>
                                            <Button
                                                variant='ghost'
                                                size='sm'
                                                type='button'
                                                disabled={busy}
                                                onClick={() => {
                                                    setActionError('')
                                                    setDeleting(alert.id)
                                                }}
                                            >
                                                Delete
                                            </Button>
                                        </div>
                                    )}
                                </li>
                            )
                        })}
                    </ul>
                )}
            </CardContent>
        </Card>
    )
}

export default function PrometheusAlerts({
    connection,
    storageKey,
    expression,
}: {
    connection?: PrometheusConnection
    storageKey: string
    expression?: string
}) {
    const { data: session } = useSession()
    if (!connection || (connection.kind === 'direct' && !isDesktop)) {
        return (
            <Card>
                <CardContent>
                    <h2 className='font-semibold'>Prometheus alerts</h2>
                    <p className='mt-1 text-sm text-muted-foreground'>
                        Choose a configured Prometheus source for server-side alerts or open the source in the desktop
                        app.
                    </p>
                </CardContent>
            </Card>
        )
    }
    const account = session?.user.id ?? null
    const sourceKey = connection.kind === 'direct' ? connection.endpoint : 'managed'
    return (
        <AlertWorkspace
            key={storageKey + ':' + sourceKey}
            connection={connection}
            account={account}
            expression={expression}
        />
    )
}
