'use client'

import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Dialog } from 'radix-ui'
import type { MonitorHistoryRange } from '@fullstack-starter/shared'
import { LuChartNoAxesCombined, LuPlus } from 'react-icons/lu'
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Combobox } from '@/components/ui/combobox'
import { Input } from '@/components/ui/input'
import PrometheusChart from './PrometheusChart'
import TimeRangePicker from './TimeRangePicker'
import {
    latestPrometheusRows,
    makeCheckoutDashboard,
    maxDashboardPanels,
    metricPrometheusExpression,
    newPrometheusDashboard,
    prometheusDashboardName,
    prometheusPanelForm,
    readPrometheusDashboards,
    samePrometheusConnection,
    writePrometheusDashboards,
    type PrometheusDashboard,
    type PrometheusPanel,
    type PrometheusPanelForm,
} from './prometheus-dashboards'
import { applyPrometheusFilters, discoverPrometheus } from './prometheus-discovery'
import { runPrometheusRange, type PrometheusConnection } from './prometheus-transport'
import { timeRangeBounds } from './timeRange'

type Marker = { at: number; label: string; color: string }
type Draft = { expression: string; title?: string; revision: number; connection?: PrometheusConnection }
type DashboardContext = { range: MonitorHistoryRange; host: string; connection?: PrometheusConnection }
type PanelResult = Awaited<ReturnType<typeof runPrometheusRange>>
type Editor =
    | { kind: 'dashboard'; dashboardId?: string }
    | {
          kind: 'panel'
          panel?: PrometheusPanel
          dashboardId?: string
          draft?: Draft
          connection?: PrometheusConnection
      }
type DeleteTarget = { dashboardId: string; title: string; panelId?: string }

const visualizations = [
    { value: 'series', label: 'Time series' },
    { value: 'stat', label: 'Stat' },
    { value: 'table', label: 'Table' },
] as const
const labels = (values: string[]) => values.map((value) => ({ value, label: value }))
const errorText = (failure: unknown, fallback: string) => (failure instanceof Error ? failure.message : fallback)

function connectionLabel(connection: PrometheusConnection) {
    return connection.kind === 'managed' ? 'Configured Prometheus' : connection.endpoint
}

export default function PrometheusDashboards({
    storageKey,
    connection,
    draft,
    events = [],
    onContextChange,
    onDraftHandled,
}: {
    storageKey: string
    connection?: PrometheusConnection
    draft?: Draft
    events?: Marker[]
    onContextChange?: (context: DashboardContext) => void
    onDraftHandled?: (revision: number) => void
}) {
    const key = storageKey + ':dashboards:v1'
    const [stored, setStored] = useState<{ key: string; dashboards: PrometheusDashboard[]; error?: string }>()
    const [selectedId, setSelectedId] = useState<string>()
    const [editor, setEditor] = useState<Editor>()
    const [deleting, setDeleting] = useState<DeleteTarget>()
    const [mutationError, setMutationError] = useState('')
    const seenDraft = useRef<number | undefined>(undefined)
    const ready = stored?.key === key
    const dashboard = stored?.dashboards.find(({ id }) => id === selectedId) ?? stored?.dashboards[0]

    useEffect(() => {
        function load() {
            try {
                setStored({ key, dashboards: readPrometheusDashboards(localStorage.getItem(key)) })
            } catch (failure) {
                setStored({ key, dashboards: [], error: errorText(failure, 'Dashboard storage is unavailable.') })
            }
        }
        load()
        function onStorage(event: StorageEvent) {
            if (event.key === key || event.key === null) load()
        }
        window.addEventListener('storage', onStorage)
        return () => window.removeEventListener('storage', onStorage)
    }, [key])

    useEffect(() => {
        if (!ready || !draft || seenDraft.current === draft.revision || stored?.error) return
        seenDraft.current = draft.revision
        const current = draft.connection ?? connection
        const target = stored?.dashboards.find(
            ({ connection: saved, panels }) =>
                panels.length < maxDashboardPanels && (!saved || samePrometheusConnection(saved, current)),
        )
        setEditor({ kind: 'panel', dashboardId: target?.id, draft, connection: current })
        onDraftHandled?.(draft.revision)
    }, [ready, stored, draft, connection, onDraftHandled])

    function mutate(update: (dashboards: PrometheusDashboard[]) => PrometheusDashboard[]) {
        const next = update(readPrometheusDashboards(localStorage.getItem(key)))
        localStorage.setItem(key, writePrometheusDashboards(next))
        setStored({ key, dashboards: next })
        setMutationError('')
    }

    function inDashboard(id: string, update: (dashboard: PrometheusDashboard) => PrometheusDashboard) {
        mutate((dashboards) => {
            if (!dashboards.some((item) => item.id === id)) throw new Error('This dashboard is no longer available.')
            return dashboards.map((item) => (item.id === id ? update(item) : item))
        })
    }

    function checkout() {
        try {
            const created = makeCheckoutDashboard(connection)
            mutate((dashboards) => [...dashboards, created])
            setSelectedId(created.id)
        } catch (failure) {
            setMutationError(errorText(failure, 'Could not create the dashboard.'))
        }
    }

    function saveDashboard(title: string, id?: string) {
        if (id) {
            inDashboard(id, (item) => ({ ...item, title }))
        } else {
            const created = newPrometheusDashboard(title, connection)
            mutate((dashboards) => [...dashboards, created])
            setSelectedId(created.id)
        }
        setEditor(undefined)
    }

    function savePanel(
        values: PrometheusPanelForm,
        targetId?: string,
        panelId?: string,
        source?: PrometheusConnection,
    ) {
        if (targetId) {
            inDashboard(targetId, (item) => {
                if (panelId && !item.panels.some(({ id }) => id === panelId))
                    throw new Error('This panel is no longer available.')
                if (!panelId && item.panels.length === maxDashboardPanels)
                    throw new Error('This dashboard already has eight panels.')
                if (source && item.connection && !samePrometheusConnection(source, item.connection))
                    throw new Error('Choose a dashboard using the same Prometheus source.')
                const panel = { ...values, id: panelId ?? crypto.randomUUID() }
                return {
                    ...item,
                    connection: item.connection ?? source,
                    panels: panelId
                        ? item.panels.map((entry) => (entry.id === panelId ? panel : entry))
                        : [...item.panels, panel],
                }
            })
            setSelectedId(targetId)
        } else {
            const created = newPrometheusDashboard('Prometheus dashboard', source)
            created.panels = [{ ...values, id: crypto.randomUUID() }]
            mutate((dashboards) => [...dashboards, created])
            setSelectedId(created.id)
        }
        setEditor(undefined)
    }

    function remove() {
        if (!deleting) return
        try {
            const { panelId, dashboardId } = deleting
            if (panelId) {
                inDashboard(dashboardId, (item) => ({
                    ...item,
                    panels: item.panels.filter(({ id }) => id !== panelId),
                }))
            } else {
                mutate((dashboards) => dashboards.filter(({ id }) => id !== dashboardId))
            }
        } catch (failure) {
            setMutationError(errorText(failure, 'Could not delete the item.'))
        } finally {
            setDeleting(undefined)
        }
    }

    const readOnly = !ready || Boolean(stored?.error)
    const dashboardOptions = (stored?.dashboards ?? []).map(({ id, title }) => ({ value: id, label: title }))

    return (
        <section
            id='prometheus-dashboards'
            className='grid min-w-0 scroll-mt-24 gap-4'
            aria-labelledby='prometheus-dashboards-title'
        >
            <div className='flex flex-wrap items-end justify-between gap-3'>
                <div>
                    <h2 id='prometheus-dashboards-title' className='text-lg font-medium'>
                        Prometheus dashboards
                    </h2>
                    <p className='text-xs text-muted-foreground'>Dashboards are saved on this device.</p>
                </div>
                <div className='flex flex-wrap gap-2'>
                    <Button type='button' variant='outline' disabled={readOnly} onClick={checkout}>
                        <LuChartNoAxesCombined aria-hidden='true' /> Checkout template
                    </Button>
                    <Button
                        type='button'
                        variant='outline'
                        disabled={readOnly}
                        onClick={() => setEditor({ kind: 'dashboard' })}
                    >
                        <LuPlus aria-hidden='true' /> New dashboard
                    </Button>
                </div>
            </div>

            {stored?.error && (
                <p className='inline-error' role='alert'>
                    {stored.error}
                </p>
            )}
            {mutationError && (
                <p className='inline-error' role='alert'>
                    {mutationError}
                </p>
            )}
            {ready && !stored?.error && !dashboard && (
                <p className='text-sm text-muted-foreground'>
                    Start with the Checkout template or save a query as a panel.
                </p>
            )}
            {dashboard && (
                <>
                    <div className='flex flex-wrap items-end gap-3'>
                        <div className='w-64 max-w-full'>
                            <Combobox
                                label='Dashboard'
                                value={dashboard.id}
                                options={dashboardOptions}
                                onChange={setSelectedId}
                            />
                        </div>
                        <Button
                            type='button'
                            variant='outline'
                            onClick={() => setEditor({ kind: 'dashboard', dashboardId: dashboard.id })}
                        >
                            Rename
                        </Button>
                        <Button
                            type='button'
                            variant='outline'
                            onClick={() => setDeleting({ dashboardId: dashboard.id, title: dashboard.title })}
                        >
                            Delete dashboard
                        </Button>
                    </div>
                    <DashboardWorkspace
                        key={dashboard.id}
                        dashboard={dashboard}
                        connection={dashboard.connection ?? connection}
                        events={events}
                        onContextChange={onContextChange}
                        onBind={
                            !dashboard.connection && connection
                                ? () => {
                                      try {
                                          inDashboard(dashboard.id, (item) => ({ ...item, connection }))
                                      } catch (failure) {
                                          setMutationError(errorText(failure, 'Could not save this source.'))
                                      }
                                  }
                                : undefined
                        }
                        onAdd={() =>
                            setEditor({
                                kind: 'panel',
                                dashboardId: dashboard.id,
                                connection: dashboard.connection ?? connection,
                            })
                        }
                        onEdit={(panel) =>
                            setEditor({
                                kind: 'panel',
                                dashboardId: dashboard.id,
                                panel,
                                connection: dashboard.connection ?? connection,
                            })
                        }
                        onDelete={(panel) =>
                            setDeleting({ dashboardId: dashboard.id, panelId: panel.id, title: panel.title })
                        }
                    />
                </>
            )}

            {editor?.kind === 'dashboard' && (
                <DashboardEditor
                    title={stored?.dashboards.find(({ id }) => id === editor.dashboardId)?.title}
                    close={() => setEditor(undefined)}
                    save={(title) => saveDashboard(title, editor.dashboardId)}
                />
            )}
            {editor?.kind === 'panel' && (
                <PanelEditor
                    editor={editor}
                    available={(stored?.dashboards ?? []).filter(
                        ({ connection: saved, panels }) =>
                            !editor.draft ||
                            (panels.length < maxDashboardPanels &&
                                (!saved || samePrometheusConnection(saved, editor.connection))),
                    )}
                    close={() => setEditor(undefined)}
                    save={(values, target) => savePanel(values, target, editor.panel?.id, editor.connection)}
                />
            )}
            <AlertDialog
                open={Boolean(deleting)}
                onOpenChange={(open) => {
                    if (!open) setDeleting(undefined)
                }}
            >
                <AlertDialogContent className='z-[60]'>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Delete {deleting?.title}?</AlertDialogTitle>
                        <AlertDialogDescription>
                            {deleting?.panelId
                                ? 'This removes the saved panel from the dashboard.'
                                : 'This removes the dashboard and its saved panels from this device.'}
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <AlertDialogAction variant='destructive' onClick={remove}>
                            Delete
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </section>
    )
}

function DashboardWorkspace({
    dashboard,
    connection,
    events,
    onContextChange,
    onBind,
    onAdd,
    onEdit,
    onDelete,
}: {
    dashboard: PrometheusDashboard
    connection?: PrometheusConnection
    events: Marker[]
    onContextChange?: (context: DashboardContext) => void
    onBind?: () => void
    onAdd: () => void
    onEdit: (panel: PrometheusPanel) => void
    onDelete: (panel: PrometheusPanel) => void
}) {
    const [range, setRange] = useState<MonitorHistoryRange>(dashboard.metricScope ? '1h' : '15m')
    const [selectedHost, setHost] = useState('')
    const [selectedService, setService] = useState('')
    const [discovery, setDiscovery] = useState<{
        key: string
        hosts: string[]
        services: string[]
        serviceLabel: 'service' | 'job'
        error?: string
    }>()
    const [results, setResults] = useState<{
        key: string
        bounds: ReturnType<typeof timeRangeBounds>
        panels: Record<string, { data: PanelResult } | { error: string }>
    }>()
    const [runRevision, setRunRevision] = useState(0)
    const currentSource = useRef(connection)
    currentSource.current = connection
    const metric = dashboard.metricScope
    const discoveryKey = JSON.stringify([connection, range, metric])
    const currentDiscovery = discovery?.key === discoveryKey ? discovery : undefined
    const host = selectedHost
    const service = selectedService
    const hosts = [...new Set([...(currentDiscovery?.hosts ?? []), ...(host ? [host] : [])])]
    const services = [...new Set([...(currentDiscovery?.services ?? []), ...(service ? [service] : [])])]
    const serviceLabel = currentDiscovery?.serviceLabel ?? discovery?.serviceLabel ?? 'service'
    const resultKey = JSON.stringify([connection, range, host, service, serviceLabel, dashboard.panels, runRevision])
    const displayed = results?.key === resultKey ? results : undefined
    const requested = runRevision > 0 && Boolean(connection) && dashboard.panels.length > 0
    const running = requested && !displayed
    const request = useRef({ connection, range, host, service, serviceLabel, panels: dashboard.panels })
    request.current = { connection, range, host, service, serviceLabel, panels: dashboard.panels }
    const notifyContext = useRef(onContextChange)
    notifyContext.current = onContextChange
    const connectionKey = JSON.stringify(connection)

    useEffect(() => {
        const source = currentSource.current
        if (!source) return
        const controller = new AbortController()
        const bounds = timeRangeBounds(range)
        const discover = (label: 'instance' | 'service' | 'job') =>
            discoverPrometheus(source, { ...bounds, label, ...(metric ? { metric } : {}) }, controller.signal)
        const discoverServices = async () => {
            const entries = await discover('service')
            return entries.length
                ? { entries, label: 'service' as const }
                : { entries: await discover('job'), label: 'job' as const }
        }

        void Promise.allSettled([discover('instance'), discoverServices()]).then(([hostsReply, servicesReply]) => {
            if (controller.signal.aborted) return
            setDiscovery({
                key: discoveryKey,
                hosts: hostsReply.status === 'fulfilled' ? hostsReply.value : [],
                services: servicesReply.status === 'fulfilled' ? servicesReply.value.entries : [],
                serviceLabel: servicesReply.status === 'fulfilled' ? servicesReply.value.label : 'service',
                error:
                    hostsReply.status === 'rejected' || servicesReply.status === 'rejected'
                        ? 'Some Prometheus label options could not be loaded.'
                        : undefined,
            })
        })
        return () => controller.abort()
    }, [discoveryKey, range, metric])

    useEffect(() => {
        notifyContext.current?.({ range, host, connection: currentSource.current })
    }, [range, host, connectionKey])

    useEffect(() => {
        if (!requested) return
        const { connection: source, range, panels, host, service, serviceLabel } = request.current
        if (!source) return
        const controller = new AbortController()
        const timer = setTimeout(async () => {
            const bounds = timeRangeBounds(range)
            const replies = await Promise.all(
                panels.map(async ({ id, expression }) => {
                    try {
                        const query = applyPrometheusFilters(expression, { host, service, serviceLabel })
                        const data = await runPrometheusRange(source, query, bounds, controller.signal)
                        return [id, { data }] as const
                    } catch (failure) {
                        return [id, { error: errorText(failure, 'The panel query failed.') }] as const
                    }
                }),
            )
            if (!controller.signal.aborted) setResults({ key: resultKey, bounds, panels: Object.fromEntries(replies) })
        }, 300)
        return () => {
            clearTimeout(timer)
            controller.abort()
        }
    }, [requested, resultKey])

    return (
        <>
            <Card>
                <CardContent className='grid gap-3'>
                    <div className='flex flex-wrap items-center justify-between gap-2'>
                        <p className='break-all text-sm text-muted-foreground'>
                            {connection
                                ? connectionLabel(connection)
                                : 'Connect a Prometheus source to run the dashboard.'}
                        </p>
                        {onBind && (
                            <Button type='button' variant='outline' onClick={onBind}>
                                Save this source
                            </Button>
                        )}
                    </div>
                    <div className='grid gap-3 sm:grid-cols-2'>
                        <Combobox
                            label='Host'
                            value={host}
                            options={[{ value: '', label: 'All hosts' }, ...labels(hosts)]}
                            onChange={setHost}
                            disabled={!hosts.length}
                        />
                        <Combobox
                            label='Service'
                            value={service}
                            options={[{ value: '', label: 'All services' }, ...labels(services)]}
                            onChange={setService}
                            disabled={!services.length}
                        />
                    </div>
                    {currentDiscovery?.error && (
                        <p className='text-xs text-muted-foreground' role='status'>
                            {currentDiscovery.error}
                        </p>
                    )}
                    {(host || service) &&
                        dashboard.panels.some(
                            ({ expression }) =>
                                (host && !expression.includes('{{host}}')) ||
                                (service && !expression.includes('{{service}}')),
                        ) && (
                            <p className='text-xs text-muted-foreground'>
                                Filters apply to panels that use the corresponding Host or Service variable in their
                                query.
                            </p>
                        )}
                    <div className='flex flex-wrap items-center gap-2'>
                        <TimeRangePicker value={range} onChange={setRange} />
                        <Button
                            type='button'
                            className='primary-btn'
                            onClick={() => setRunRevision((revision) => revision + 1)}
                            disabled={!connection || !dashboard.panels.length || running}
                        >
                            {running ? 'Running…' : 'Run dashboard'}
                        </Button>
                        <Button
                            type='button'
                            variant='outline'
                            onClick={onAdd}
                            disabled={dashboard.panels.length >= maxDashboardPanels}
                        >
                            <LuPlus aria-hidden='true' /> Add panel
                        </Button>
                    </div>
                </CardContent>
            </Card>
            {running && (
                <p className='text-sm text-muted-foreground' role='status'>
                    Running dashboard queries…
                </p>
            )}
            {!dashboard.panels.length && (
                <p className='text-sm text-muted-foreground'>Add a panel to start this dashboard.</p>
            )}
            <div className='grid min-w-0 gap-4 xl:grid-cols-2'>
                {dashboard.panels.map((panel) => {
                    const reply = displayed?.panels[panel.id]
                    return (
                        <Card className='chart-card min-w-0 ring-0' key={panel.id}>
                            <CardContent className='grid min-w-0 gap-3'>
                                <div className='flex flex-wrap items-center justify-between gap-2'>
                                    <h3 className='min-w-0 break-words font-medium'>{panel.title}</h3>
                                    <div className='flex flex-wrap gap-2'>
                                        <Button
                                            type='button'
                                            variant='outline'
                                            size='sm'
                                            aria-label={'Edit ' + panel.title}
                                            onClick={() => onEdit(panel)}
                                        >
                                            Edit
                                        </Button>
                                        <Button
                                            type='button'
                                            variant='outline'
                                            size='sm'
                                            aria-label={'Delete ' + panel.title}
                                            onClick={() => onDelete(panel)}
                                        >
                                            Delete
                                        </Button>
                                    </div>
                                </div>
                                {!reply && (
                                    <p className='text-sm text-muted-foreground'>
                                        {running ? 'Waiting for samples…' : 'Run the dashboard to load samples.'}
                                    </p>
                                )}
                                {reply && 'error' in reply && (
                                    <p className='inline-error' role='alert'>
                                        {reply.error}
                                    </p>
                                )}
                                {reply && 'data' in reply && displayed && (
                                    <PanelVisualization
                                        panel={panel}
                                        data={reply.data}
                                        bounds={displayed.bounds}
                                        events={events}
                                    />
                                )}
                            </CardContent>
                        </Card>
                    )
                })}
            </div>
        </>
    )
}

function PanelVisualization({
    panel,
    data,
    bounds,
    events,
}: {
    panel: PrometheusPanel
    data: PanelResult
    bounds: ReturnType<typeof timeRangeBounds>
    events: Marker[]
}) {
    const latest = panel.visualization === 'series' ? [] : latestPrometheusRows(data.series, data.points)
    const unit = panel.unit === '%' ? '%' : panel.unit ? ' ' + panel.unit : undefined
    const format = (value: number) => value.toLocaleString(undefined, { maximumSignificantDigits: 6 }) + (unit ?? '')
    return (
        <>
            {!data.hasSamples ? (
                <p className='text-sm text-muted-foreground'>No plottable samples for this time range.</p>
            ) : panel.visualization === 'series' ? (
                <PrometheusChart data={{ ...data, bounds }} unit={unit} markers={events} />
            ) : panel.visualization === 'stat' ? (
                <dl className='grid grid-cols-[repeat(auto-fit,minmax(min(150px,100%),1fr))] gap-3'>
                    {latest.map(({ key, label, value, at }) => (
                        <div className='grid min-w-0 gap-1 rounded-lg border border-border p-3' key={key}>
                            <dt className='break-all text-xs text-muted-foreground'>{label}</dt>
                            <dd className='grid gap-1 font-mono text-lg tabular-nums'>
                                {format(value)}
                                <time className='text-xs text-muted-foreground' dateTime={new Date(at).toISOString()}>
                                    {new Date(at).toLocaleString()}
                                </time>
                            </dd>
                        </div>
                    ))}
                </dl>
            ) : (
                <div className='overflow-x-auto'>
                    <table className='w-full text-left text-sm'>
                        <caption className='mb-2 text-left text-xs text-muted-foreground'>
                            Latest sample per series
                        </caption>
                        <thead>
                            <tr className='border-b border-border'>
                                <th scope='col' className='py-1 pr-3'>
                                    Series
                                </th>
                                <th scope='col' className='py-1 pr-3'>
                                    Value
                                </th>
                                <th scope='col' className='py-1'>
                                    Time
                                </th>
                            </tr>
                        </thead>
                        <tbody>
                            {latest.map(({ key, label, value, at }) => (
                                <tr className='border-b border-border last:border-0' key={key}>
                                    <th scope='row' className='max-w-72 break-all py-2 pr-3 text-xs font-normal'>
                                        {label}
                                    </th>
                                    <td className='whitespace-nowrap py-2 pr-3 font-mono'>{format(value)}</td>
                                    <td className='whitespace-nowrap py-2 text-xs'>
                                        <time dateTime={new Date(at).toISOString()}>
                                            {new Date(at).toLocaleString()}
                                        </time>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
            {data.warnings.length > 0 && (
                <ul className='list-disc space-y-1 pl-5 text-xs text-muted-foreground'>
                    {data.warnings.map((warning, index) => (
                        <li key={index}>{warning}</li>
                    ))}
                </ul>
            )}
        </>
    )
}

function DashboardEditor({ title, close, save }: { title?: string; close: () => void; save: (title: string) => void }) {
    const [name, setName] = useState(title ?? '')
    const [error, setError] = useState('')
    function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault()
        try {
            save(prometheusDashboardName.parse(name))
        } catch (failure) {
            setError(name.trim() ? errorText(failure, 'Could not save the dashboard.') : 'Enter a dashboard name.')
        }
    }
    return (
        <Dialog.Root
            open
            onOpenChange={(open) => {
                if (!open) close()
            }}
        >
            <Dialog.Portal>
                <Dialog.Overlay className='dialog-shade' />
                <Dialog.Content className='sheet'>
                    <Dialog.Title>{title ? 'Rename dashboard' : 'New dashboard'}</Dialog.Title>
                    <Dialog.Description>Choose a name for your saved panels.</Dialog.Description>
                    <form onSubmit={submit}>
                        <label className='text-sm'>
                            Dashboard name
                            <Input
                                value={name}
                                onChange={(event) => setName(event.target.value)}
                                maxLength={80}
                                required
                            />
                        </label>
                        {error && (
                            <p className='inline-error' role='alert'>
                                {error}
                            </p>
                        )}
                        <div className='flex flex-wrap justify-end gap-2'>
                            <Dialog.Close asChild>
                                <Button type='button' variant='outline'>
                                    Cancel
                                </Button>
                            </Dialog.Close>
                            <Button type='submit' className='primary-btn'>
                                Save dashboard
                            </Button>
                        </div>
                    </form>
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
    )
}

function PanelEditor({
    editor,
    available,
    close,
    save,
}: {
    editor: Extract<Editor, { kind: 'panel' }>
    available: PrometheusDashboard[]
    close: () => void
    save: (values: PrometheusPanelForm, target?: string) => void
}) {
    const savedExpression = editor.draft?.expression.trim() ?? ''
    const [title, setTitle] = useState(editor.panel?.title ?? editor.draft?.title?.slice(0, 80) ?? '')
    const [expression, setExpression] = useState(editor.panel?.expression ?? savedExpression)
    const [unit, setUnit] = useState(editor.panel?.unit ?? '')
    const [visualization, setVisualization] = useState<PrometheusPanelForm['visualization']>(
        editor.panel?.visualization ?? 'series',
    )
    const [target, setTarget] = useState(editor.dashboardId ?? '')
    const [metrics, setMetrics] = useState<string[]>([])
    const [metric, setMetric] = useState('')
    const [error, setError] = useState('')
    const source = editor.connection

    useEffect(() => {
        if (!source) return
        const controller = new AbortController()
        const end = Date.now()
        void discoverPrometheus(source, { label: '__name__', start: end - 3_600_000, end }, controller.signal)
            .then((values) => {
                if (!controller.signal.aborted)
                    setMetrics(values.filter((value) => /^[a-zA-Z_:][a-zA-Z0-9_:]*$/.test(value)))
            })
            .catch(() => undefined)
        return () => controller.abort()
    }, [source])

    function insertMetric() {
        if (!metric) return
        setExpression(metricPrometheusExpression(metric))
        if (!title.trim()) setTitle(metric.slice(0, 80))
    }

    function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault()
        const result = prometheusPanelForm.safeParse({ title, expression, unit, visualization })
        if (!result.success) {
            setError(result.error.issues[0]?.message ?? 'Check the panel settings.')
            return
        }
        try {
            save(result.data, target || undefined)
        } catch (failure) {
            setError(errorText(failure, 'Could not save the panel.'))
        }
    }

    return (
        <Dialog.Root
            open
            onOpenChange={(open) => {
                if (!open) close()
            }}
        >
            <Dialog.Portal>
                <Dialog.Overlay className='dialog-shade' />
                <Dialog.Content className='sheet'>
                    <Dialog.Title>{editor.panel ? 'Edit panel' : 'Save Prometheus panel'}</Dialog.Title>
                    <Dialog.Description>Choose a dashboard, query, and visualization for the panel.</Dialog.Description>
                    <form onSubmit={submit}>
                        {editor.draft && (
                            <Combobox
                                label='Save to dashboard'
                                value={target}
                                options={[
                                    { value: '', label: 'Create a dashboard' },
                                    ...available.map(({ id, title }) => ({ value: id, label: title })),
                                ]}
                                onChange={setTarget}
                            />
                        )}
                        <label className='text-sm'>
                            Panel title
                            <Input
                                value={title}
                                onChange={(event) => setTitle(event.target.value)}
                                maxLength={80}
                                required
                            />
                        </label>
                        {metrics.length > 0 && (
                            <div className='grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2'>
                                <Combobox
                                    label='Metric'
                                    value={metric}
                                    options={[{ value: '', label: 'Choose a metric' }, ...labels(metrics)]}
                                    onChange={setMetric}
                                />
                                <Button type='button' variant='outline' disabled={!metric} onClick={insertMetric}>
                                    Use metric
                                </Button>
                            </div>
                        )}
                        <label className='text-sm'>
                            PromQL expression
                            <textarea
                                className='min-h-24 w-full rounded-md border border-input bg-background p-2.5 font-mono text-sm focus-visible:border-ring'
                                value={expression}
                                onChange={(event) => setExpression(event.target.value)}
                                maxLength={2048}
                                required
                                spellCheck={false}
                                aria-describedby='prometheus-panel-filter-help'
                            />
                        </label>
                        <p id='prometheus-panel-filter-help' className='!m-0 text-xs'>
                            Use <code>{'{{host}}'}</code> and <code>{'{{service}}'}</code> in regex label matchers to
                            follow the dashboard filters. A metric inserted above includes both.
                        </p>
                        <div className='grid grid-cols-2 gap-3'>
                            <Combobox
                                label='Visualization'
                                value={visualization}
                                options={visualizations}
                                onChange={setVisualization}
                            />
                            <label className='text-sm'>
                                Unit
                                <Input
                                    value={unit}
                                    onChange={(event) => setUnit(event.target.value)}
                                    maxLength={24}
                                    placeholder='ms, %, req/s'
                                />
                            </label>
                        </div>
                        {error && (
                            <p className='inline-error' role='alert'>
                                {error}
                            </p>
                        )}
                        <div className='flex flex-wrap justify-end gap-2'>
                            <Dialog.Close asChild>
                                <Button type='button' variant='outline'>
                                    Cancel
                                </Button>
                            </Dialog.Close>
                            <Button type='submit' className='primary-btn'>
                                Save panel
                            </Button>
                        </div>
                    </form>
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
    )
}
