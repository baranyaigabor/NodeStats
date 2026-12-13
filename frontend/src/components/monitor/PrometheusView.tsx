'use client'

import Link from 'next/link'
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type SubmitEvent } from 'react'
import type { MonitorHistoryRange } from '@fullstack-starter/shared'
import { LuArrowLeft, LuArrowUpRight } from 'react-icons/lu'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Combobox } from '@/components/ui/combobox'
import { Input } from '@/components/ui/input'
import { workspaceHref } from '@/lib/auth-redirect'
import { isDesktop } from '@/lib/native/platform'
import { useSession } from '@/lib/use-session'
import PrometheusAlerts from './prometheus-alerts'
import PrometheusChart from './PrometheusChart'
import PrometheusDashboards from './PrometheusDashboards'
import PrometheusEventLinks from './PrometheusEventLinks'
import PrometheusExplorePicker from './PrometheusExplorePicker'
import { monitor } from './data'
import { workspaceHostEventHistory } from './host-events'
import { linkedHostEvents, readPrometheusHostLinks, type PrometheusHostLink } from './prometheus-events'
import { prometheusConnectionKey, runPrometheusRange, type PrometheusConnection } from './prometheus-transport'
import TimeRangePicker from './TimeRangePicker'
import { timeRangeBounds } from './timeRange'

type RangeResult = Awaited<ReturnType<typeof runPrometheusRange>> & {
    expression: string
    bounds: ReturnType<typeof timeRangeBounds>
    connection: PrometheusConnection
}
type DashboardContext = { range: MonitorHistoryRange; host: string; connection?: PrometheusConnection }

const connections = [
    { value: 'managed', label: 'Configured Prometheus' },
    { value: 'direct', label: 'Server URL' },
] as const
const views = [
    { value: 'explore', label: 'Explore' },
    { value: 'dashboards', label: 'Dashboards' },
    { value: 'alerts', label: 'Alerts' },
] as const
const serverJournalVersion = () => 0

function PrometheusWorkspace({ storageKey, user }: { storageKey: string; user?: string }) {
    const [endpoint, setEndpoint] = useState('')
    const [managedAvailable, setManagedAvailable] = useState(false)
    const [connectionChoice, setConnection] = useState<'managed' | 'direct'>()
    const managed = (connectionChoice ?? (managedAvailable && !endpoint ? 'managed' : 'direct')) === 'managed'
    const connection = useMemo<PrometheusConnection | undefined>(() => {
        if (managed) return { kind: 'managed' }
        return endpoint.trim() ? { kind: 'direct', endpoint: endpoint.trim() } : undefined
    }, [endpoint, managed])
    const [view, setView] = useState<(typeof views)[number]['value']>('explore')
    const [expression, setExpression] = useState('up')
    const [range, setRange] = useState<MonitorHistoryRange>('15m')
    const [result, setResult] = useState<RangeResult>()
    const [error, setError] = useState('')
    const [pending, setPending] = useState(false)
    const active = useRef<AbortController | null>(null)
    const nextDraft = useRef(0)
    const [draft, setDraft] = useState<{ expression: string; revision: number; connection: PrometheusConnection }>()
    const [dashboardContext, setDashboardContext] = useState<DashboardContext>()
    const [links, setLinks] = useState<PrometheusHostLink[]>([])
    const journal = useMemo(() => workspaceHostEventHistory(user), [user])
    useSyncExternalStore(journal.subscribe, journal.version, serverJournalVersion)

    useEffect(() => {
        try {
            setEndpoint(localStorage.getItem(storageKey) ?? '')
            setLinks(readPrometheusHostLinks(localStorage.getItem(storageKey + ':host-links')))
        } catch {
            // Queries are still usable without persistent browser storage.
        }
        return () => {
            active.current?.abort()
            active.current = null
        }
    }, [storageKey])

    useEffect(() => {
        if (!user) return
        const controller = new AbortController()
        void monitor<{ available: boolean }>('/prometheus/source', 'GET', undefined, controller.signal)
            .then(({ available }) => {
                if (!controller.signal.aborted) setManagedAvailable(available)
            })
            .catch(() => undefined)
        return () => controller.abort()
    }, [user])

    async function run(event: SubmitEvent<HTMLFormElement>) {
        if (event.target !== event.currentTarget) return
        event.preventDefault()
        if (active.current || !connection) return
        setError('')
        setResult(undefined)
        const controller = new AbortController()
        active.current = controller
        setPending(true)
        try {
            const bounds = timeRangeBounds(range)
            const query = expression.trim()
            const data = await runPrometheusRange(connection, query, bounds, controller.signal)
            if (active.current !== controller || controller.signal.aborted) return
            setResult({ ...data, expression: query, bounds, connection })
            try {
                if (connection.kind === 'direct') localStorage.setItem(storageKey, connection.endpoint)
            } catch {
                // A query result can still be displayed without persistent storage.
            }
        } catch (failure) {
            if (active.current !== controller || controller.signal.aborted) return
            setError(failure instanceof Error ? failure.message : 'The Prometheus query failed.')
        } finally {
            if (active.current === controller) {
                active.current = null
                setPending(false)
            }
        }
    }

    function changeLinks(updated: PrometheusHostLink[]) {
        try {
            localStorage.setItem(storageKey + ':host-links', JSON.stringify(updated))
            setLinks(updated)
            return true
        } catch {
            return false
        }
    }

    const contextConnection =
        view === 'dashboards' ? (dashboardContext?.connection ?? connection) : (result?.connection ?? connection)
    const eventBounds =
        view === 'dashboards'
            ? timeRangeBounds(dashboardContext?.range ?? range)
            : (result?.bounds ?? timeRangeBounds(range))
    const eventHost = view === 'dashboards' ? (dashboardContext?.host ?? '') : ''
    const annotations = contextConnection
        ? linkedHostEvents(links, prometheusConnectionKey(contextConnection), eventHost, journal.read, eventBounds)
        : []

    return (
        <div className='grid gap-4'>
            <Card className='min-w-0'>
                <CardContent className='grid gap-3'>
                    {managedAvailable && (
                        <Combobox
                            label='Data source'
                            value={managed ? 'managed' : 'direct'}
                            disabled={pending}
                            options={connections}
                            onChange={(value) => {
                                setConnection(value)
                                setResult(undefined)
                            }}
                        />
                    )}
                    {!managed && (
                        <div className='grid min-w-0 gap-2 text-sm'>
                            <label htmlFor='prometheus-server-url'>Prometheus server URL</label>
                            <Input
                                id='prometheus-server-url'
                                className='h-10 font-mono'
                                type='url'
                                placeholder='http://localhost:9090'
                                disabled={pending}
                                value={endpoint}
                                aria-describedby={isDesktop ? undefined : 'prometheus-server-help'}
                                onChange={(event) => {
                                    setEndpoint(event.target.value)
                                    setResult(undefined)
                                }}
                            />
                            {!isDesktop && (
                                <p className='text-xs text-muted-foreground' id='prometheus-server-help'>
                                    Use a configured source or a browser-reachable Prometheus server that allows
                                    requests from this site.
                                </p>
                            )}
                        </div>
                    )}
                </CardContent>
            </Card>
            <nav aria-label='Prometheus views' className='flex flex-wrap gap-2'>
                {views.map(({ value, label }) => (
                    <button
                        key={value}
                        type='button'
                        className='outline-btn aria-pressed:border-primary'
                        aria-pressed={view === value}
                        onClick={() => {
                            if (view === 'dashboards' && value !== 'dashboards') {
                                setDraft(undefined)
                                setDashboardContext(undefined)
                            }
                            setView(value)
                        }}
                    >
                        {label}
                    </button>
                ))}
            </nav>

            {view === 'explore' && (
                <>
                    <Card className='min-w-0'>
                        <CardContent>
                            <form onSubmit={run} className='grid gap-4'>
                                <label className='grid min-w-0 gap-2 text-sm'>
                                    PromQL expression
                                    <textarea
                                        className='min-h-20 w-full rounded-lg border border-input bg-input/30 px-2.5 py-2 font-mono text-base transition-colors focus-visible:border-ring disabled:cursor-not-allowed disabled:opacity-50 md:text-sm'
                                        rows={2}
                                        required
                                        value={expression}
                                        disabled={pending}
                                        onChange={(event) => setExpression(event.target.value)}
                                        spellCheck={false}
                                    />
                                </label>
                                {connection && (
                                    <PrometheusExplorePicker
                                        connection={connection}
                                        bounds={() => timeRangeBounds(range)}
                                        onExpression={setExpression}
                                    />
                                )}
                                <div className='flex flex-wrap items-center gap-3'>
                                    <TimeRangePicker value={range} onChange={setRange} />
                                    <Button
                                        className='primary-btn focus-visible:ring-2 focus-visible:ring-ring'
                                        type='submit'
                                        disabled={!connection || pending}
                                    >
                                        {pending ? 'Running…' : 'Run query'}
                                    </Button>
                                </div>
                            </form>
                        </CardContent>
                    </Card>
                    {pending && (
                        <p className='text-sm text-muted-foreground' role='status'>
                            Querying Prometheus…
                        </p>
                    )}
                    {error && (
                        <p role='alert' className='inline-error'>
                            {error}
                        </p>
                    )}
                    {result && (
                        <section aria-label='Query result' className='min-w-0'>
                            <Card className='chart-card ring-0'>
                                <CardContent className='grid min-w-0 gap-3'>
                                    <div className='overview-title flex flex-wrap'>
                                        <h2 className='font-mono break-all'>{result.expression}</h2>
                                        <Button
                                            type='button'
                                            variant='outline'
                                            onClick={() => {
                                                setDraft({
                                                    expression: result.expression,
                                                    revision: ++nextDraft.current,
                                                    connection: result.connection,
                                                })
                                                setView('dashboards')
                                            }}
                                        >
                                            Save as panel
                                        </Button>
                                    </div>
                                    {result.hasSamples ? (
                                        <PrometheusChart data={result} markers={annotations} />
                                    ) : (
                                        <p className='plot-empty' role='status'>
                                            No plottable samples for this time range.
                                        </p>
                                    )}
                                    {result.warnings.length > 0 && (
                                        <ul className='list-disc space-y-1 pl-5 text-sm text-muted-foreground'>
                                            {result.warnings.map((warning, index) => (
                                                <li key={index}>{warning}</li>
                                            ))}
                                        </ul>
                                    )}
                                </CardContent>
                            </Card>
                        </section>
                    )}
                </>
            )}
            {view === 'dashboards' && (
                <PrometheusDashboards
                    storageKey={storageKey}
                    connection={connection}
                    draft={draft}
                    events={annotations}
                    onContextChange={setDashboardContext}
                    onDraftHandled={(revision) =>
                        setDraft((current) => (current?.revision === revision ? undefined : current))
                    }
                />
            )}
            {view === 'alerts' && (
                <PrometheusAlerts
                    connection={connection}
                    storageKey={storageKey}
                    expression={result?.expression ?? expression}
                />
            )}
            {view !== 'alerts' && (
                <PrometheusEventLinks
                    key={contextConnection ? prometheusConnectionKey(contextConnection) : 'no-source'}
                    user={user}
                    connection={contextConnection}
                    links={links}
                    bounds={eventBounds}
                    annotations={annotations}
                    change={changeLinks}
                />
            )}
        </div>
    )
}

export default function PrometheusView() {
    const { data: session } = useSession()
    const user = session?.user.id
    const storageKey = 'nodestats:prometheus:' + (user ?? 'local')
    return (
        <section className='motion-view mx-auto max-w-5xl px-4 py-6 sm:px-8 sm:py-8'>
            <Link
                href={workspaceHref(user)}
                className='back-link mb-4 rounded-sm focus-visible:ring-2 focus-visible:ring-ring'
            >
                <LuArrowLeft aria-hidden='true' />
                Back to workspace
            </Link>
            <header className='node-heading flex-wrap'>
                <div>
                    <h1>Prometheus</h1>
                    <p className='node-meta'>Explore metrics, build dashboards, and monitor alerts.</p>
                </div>
                <Link href='/prometheus-showcase' className='outline-btn focus-visible:ring-2 focus-visible:ring-ring'>
                    Try the showcase
                    <LuArrowUpRight aria-hidden='true' />
                </Link>
            </header>
            <PrometheusWorkspace key={storageKey} storageKey={storageKey} user={user} />
        </section>
    )
}
