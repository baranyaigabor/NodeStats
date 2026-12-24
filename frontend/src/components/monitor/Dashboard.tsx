'use client'
import Link from 'next/link'
import dynamic from 'next/dynamic'
import SavedViews from './SavedViews'
import MetricsExport from './MetricsExport'
import { readViewRange, viewQuery, writeViewRange } from './saved-view'
import { compareEntryHref } from './compare/compare-link'
import CpuCoreHeatmap from './heatmap/CpuCoreHeatmap'
import type { PairedHost } from './sections/paired-host'
import { SectionPanels, SectionViewPanel } from './sections/SectionPanels'
import SectionViewTabs from './sections/SectionViewTabs'
import { resolveHostView } from './sections/section-view'
import TimeRangePicker from './TimeRangePicker'
import { hostViews, workspaceTreePath, type HostView } from './monitor-queries'
import { supportsDriveHealth } from './storage-data'
const Fleet = dynamic(() => import('./Fleet'))
import { memo, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, type CSSProperties } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { toast } from 'sonner'
import { ApiError } from '@/lib/api/errors'
import { createWorkspaceTreePoller } from './workspace-tree-poller'
import { Collapsible } from 'radix-ui'
import {
    LuActivity,
    LuArrowUpRight,
    LuContainer,
    LuChevronRight,
    LuExternalLink,
    LuHardDrive,
    LuListTree,
    LuLayers,
    LuMonitor,
    LuPanelLeftOpen,
    LuPlus,
    LuRadio,
    LuServer,
} from 'react-icons/lu'
import {
    desktopPlatform,
    localNodeId,
    matchesDesktopHost,
    saveDesktopPreferences,
    useCollectorStatus,
    useDesktopPreferences,
    useLocalCollectionPaused,
    type LocalSnapshot,
} from '@/lib/native/desktop'
import { isDesktop } from '@/lib/native/platform'
import { connectNodeLoginPath } from '@/lib/auth-redirect'
import { useSession } from '@/lib/use-session'
import Sidebar, { type Editor } from './Sidebar'
import EditorDialog from './EditorDialog'
import type { Batch } from './Timeline'
import MetricIcon from './MetricIcon'
import HostEvents from './HostEvents'
import type { MetricEventGap } from './event-presentation'
const StorageView = dynamic(() => import('./StorageView'))
const EnergyCost = dynamic(() => import('./EnergyCost'))
import { useAlertInbox } from '@/components/desktop/alert-inbox'
import { useStorageViewPalette, useWorkspacePalette } from '@/components/palette/palette-hooks'
import { useMemoryGrowthPalette } from './anomaly/useMemoryGrowthPalette'
import { useInsightsPalette } from './insights/use-insights-palette'
import { parseDriftHostEvents } from './drift-events'
import { operationEvent, sampleEvents, workspaceHostEventHistory, type HostEventHistory } from './host-events'
import { timeRangeBounds } from './timeRange'
import { useWorkspaceVisibility } from './useWorkspaceVisibility'
import { readingsWithPing, showsPing } from './paired-ping'
import { nextLocalSnapshot, recallLocalSnapshot, rememberLocalSnapshot } from './local-snapshot-cache'
import { usePairedPing } from './use-paired-ping'
import { formatBacklogStatus } from './backlog-status'
import { notifyNodeRefreshChange, openTaskManagerWindow } from '@/lib/task-manager-window'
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
const WorkloadView = dynamic(() => import('./WorkloadView'), {
    loading: () => (
        <div className='loading-pane' role='status'>
            Opening workload…
        </div>
    ),
})
const WorkloadCharts = dynamic(() => import('./WorkloadCharts'))
const FrametimeChart = dynamic(() => import('@/components/desktop/FrametimeChart'))
import { throttleMarkers } from './chart-markers'
import { collectWorkloadLeaves, findWorkload, workloadHierarchy, type WorkloadTarget } from './workload-hierarchy'
import { clampSidebarWidth, readSavedSidebarWidth, writeSavedSidebarWidth } from './sidebar-width'
import {
    deduplicateMonitorNodes,
    formatRefreshInterval,
    MONITOR_REFRESH_DEFAULT_MS,
    MONITOR_REFRESH_LOCAL_DEFAULT_MS,
    monitorWorkloads,
    supportsTaskManager,
    type MonitorHistoryRange,
    type WorkloadOperation,
    type WorkloadActions,
} from '@fullstack-starter/shared'
import {
    clock,
    colors,
    fmt,
    groupNames,
    monitor,
    online,
    overview,
    primary,
    readingDefinition,
    sensorGroupElementId,
    sensorGroupScrollDistance,
    type Folder,
    type Group,
    type NodeInfo,
    type Reading,
    type Point,
    type Sample,
    type Tree,
} from './data'

const emptyTree: Tree = { nodes: [], folders: [] }
const emptyPoints: Point[] = []
const hostViewIcons = { overview: LuActivity, storage: LuHardDrive, events: LuListTree, workloads: LuContainer }
function folderDeletedMessage(movedNodes: number) {
    if (movedNodes <= 0) return 'Folder deleted.'
    return `Folder deleted. ${movedNodes === 1 ? '1 node' : `${movedNodes} nodes`} moved to Ungrouped.`
}
function Empty({ connect }: { connect: () => void }) {
    return (
        <section className='empty-setup'>
            <LuServer className='setup-server' aria-hidden='true' />
            <div className='empty-text'>
                <h1>Connect your first node</h1>
                <p>Start the client on your machine, then enter its pairing code here to see live readings.</p>
                <div className='setup-actions'>
                    <button className='primary-btn' onClick={connect}>
                        <LuPlus />
                        Connect node
                    </button>
                    <Link className='back-link' href='/downloads'>
                        Get the client <LuArrowUpRight />
                    </Link>
                </div>
            </div>
        </section>
    )
}
const MiniTrend = memo(function MiniTrend({
    points,
    resolution,
    refreshIntervalMs,
}: {
    points: Point[]
    resolution: number
    refreshIntervalMs?: number
}) {
    if (points.length < 2) return <span className='mini-trend empty' aria-hidden='true' />
    const start = Date.parse(points[0].at),
        span = Date.parse(points[points.length - 1].at) - start
    const values = points.map((point) => point.value)
    const min = Math.min(...values),
        max = Math.max(...values)
    const gapMs = Math.max(resolution * 1000, refreshIntervalMs ?? 2000) * 1.8
    let previousTime = start
    const path = points
        .map((point, i) => {
            const time = Date.parse(point.at)
            const gap = i === 0 || time - previousTime > gapMs
            previousTime = time
            const x = (100 * (time - start)) / (span || 1),
                y = max === min ? 11 : 19 - (16 * (point.value - min)) / (max - min)
            return (gap ? 'M' : 'L') + x.toFixed(1) + ' ' + y.toFixed(1)
        })
        .join(' ')
    return (
        <svg aria-hidden='true' className='mini-trend' viewBox='0 0 100 22' preserveAspectRatio='none'>
            <path d={path} fill='none' stroke='currentColor' vectorEffect='non-scaling-stroke' strokeWidth='1.4' />
        </svg>
    )
})
function MetricTile({
    group,
    reading,
    history,
    refreshIntervalMs,
    selected,
    onPick,
}: {
    group: Group
    reading?: Reading
    history: Batch | null
    refreshIntervalMs?: number
    selected: boolean
    onPick: () => void
}) {
    return (
        <button
            className={'metric-tile' + (selected ? ' active' : '')}
            style={{ '--signal': colors[group] } as CSSProperties}
            onClick={onPick}
            aria-pressed={selected}
            disabled={!reading}
            title={reading?.label || 'No sensor reported'}
        >
            <span className='tile-head'>
                <MetricIcon group={group} compact />
                {groupNames[group]}
            </span>
            <b>{fmt(reading?.value, reading?.unit)}</b>
            <span className='tile-detail'>{reading?.value == null ? 'Unavailable' : reading.label}</span>
            <MiniTrend
                points={(reading && history?.series[reading.key]) || emptyPoints}
                resolution={history?.resolutionSeconds || 2}
                refreshIntervalMs={refreshIntervalMs}
            />
        </button>
    )
}
function SensorGroup({
    group,
    list,
    selected,
    platform,
    onPick,
}: {
    group: Group
    list: Reading[]
    selected: string
    platform?: string
    onPick: (key: string) => void
}) {
    const [open, setOpen] = useState(false)
    const section = useRef<HTMLElement>(null)
    const scrollBehavior = useRef<ScrollBehavior>('instant')

    useEffect(() => {
        if (!open) return
        const current = section.current
        const workspace = current?.closest('.workspace-main')
        if (!current || !workspace) return

        let scrolled = false
        let timer: ReturnType<typeof setTimeout> | undefined

        const scrollIntoPlace = () => {
            if (scrolled) return
            scrolled = true
            if (timer !== undefined) clearTimeout(timer)
            const viewport = workspace.getBoundingClientRect()
            const bounds = current.getBoundingClientRect()
            const distance = sensorGroupScrollDistance(viewport.top, viewport.height, bounds.top)
            if (distance > 1) {
                workspace.scrollBy({ top: distance, behavior: scrollBehavior.current })
            }
        }

        const content = current.querySelector('.sensor-rows')
        const onAnimationEnd = (event: Event) => {
            if (event.target === content) scrollIntoPlace()
        }

        const frame = requestAnimationFrame(() => {
            const animating =
                typeof content?.getAnimations === 'function' &&
                content.getAnimations().some((animation) => animation.playState === 'running')
            if (!animating) {
                scrollIntoPlace()
                return
            }
            content.addEventListener('animationend', onAnimationEnd, { once: true })
            timer = setTimeout(scrollIntoPlace, 260)
        })

        return () => {
            cancelAnimationFrame(frame)
            if (timer !== undefined) clearTimeout(timer)
            content?.removeEventListener('animationend', onAnimationEnd)
        }
    }, [open])

    return (
        <Collapsible.Root asChild open={open} onOpenChange={setOpen}>
            <section ref={section} id={sensorGroupElementId(group)} className='sensor-group'>
                <Collapsible.Trigger
                    className='sensor-toggle'
                    onClick={() => {
                        scrollBehavior.current = window.matchMedia('(prefers-reduced-motion: reduce)').matches
                            ? 'instant'
                            : 'smooth'
                    }}
                >
                    <MetricIcon group={group} />
                    <b>{groupNames[group]}</b>
                    <span>
                        {list.length} {list.length === 1 ? 'reading' : 'readings'}
                    </span>
                    <LuChevronRight className='collapse-chevron' aria-hidden='true' />
                </Collapsible.Trigger>
                <Collapsible.Content className='sensor-rows motion-collapse'>
                    {list.map((m) => (
                        <button
                            key={m.key}
                            aria-pressed={selected === m.key}
                            title={readingDefinition(m.key, platform)}
                            onClick={() => onPick(m.key)}
                            className={'sensor-row' + (selected === m.key ? ' current' : '')}
                        >
                            <span>
                                {m.label}
                                <small>{m.value == null ? m.reason || 'Unavailable on this node' : m.scope}</small>
                            </span>
                            <b>{fmt(m.value, m.unit)}</b>
                            <LuArrowUpRight />
                        </button>
                    ))}
                </Collapsible.Content>
            </section>
        </Collapsible.Root>
    )
}
function withCoreDisplayLabel(reading: Reading): Reading {
    const match = /^cpu\.(core|frequency)\.(\d+)$/.exec(reading.key)
    if (!match) return reading
    const number = Number(match[2]) + 1
    return { ...reading, label: match[1] === 'frequency' ? `Core ${number} clock` : `Core ${number}` }
}

function NodeView({
    openNodeStorage,
    selected,
    setSelected,
    view: requestedView,
    setView,
    node,
    eventHistory,
    openWorkload,
    folderName,
    local,
    paired,
    active,
    workload,
    quickWorkloadAction,
    managementHostId,
    signedIn,
    workloadActionsEnabled,
    range,
    onRangeChange,
    onZoom,
    onZoomOut,
}: {
    selected: string
    setSelected: (key: string) => void
    node: NodeInfo
    view: HostView
    setView: (view: HostView, item?: WorkloadTarget) => void
    openNodeStorage: () => void
    eventHistory: HostEventHistory
    openWorkload: (item: WorkloadTarget) => void
    folderName?: string
    local?: LocalSnapshot
    paired?: PairedHost
    active: boolean
    workload?: WorkloadTarget
    quickWorkloadAction?: { operation: WorkloadOperation }
    managementHostId?: string
    signedIn: boolean
    workloadActionsEnabled: boolean
    range: MonitorHistoryRange
    onRangeChange: (range: MonitorHistoryRange) => void
    onZoom: (range: { from: string; to: string }) => void
    onZoomOut?: () => void
}) {
    const [remoteSample, setSample] = useState<Sample | null>(null),
        [error, setError] = useState('')
    const [history, setHistory] = useState<Batch | null>(null)
    const [timeline, setTimeline] = useState<typeof import('./Timeline').default | 'unavailable'>()
    const Timeline = timeline === 'unavailable' ? undefined : timeline
    const sample = local?.sample ?? remoteSample
    const canShowStorage = supportsDriveHealth(node, sample?.metrics ?? [])
    const view = requestedView === 'storage' && !canShowStorage ? 'overview' : requestedView
    const showTimeline = active && (view === 'overview' || view === 'events') && !workload

    useEffect(() => {
        if (!showTimeline || Timeline) return
        let active = true
        // Fetch the chart code alongside the first live reading.
        void import('./Timeline').then(
            (module) => {
                if (active) setTimeline(() => module.default)
            },
            () => {
                if (active) setTimeline('unavailable')
            },
        )
        return () => {
            active = false
        }
    }, [showTimeline, Timeline])

    const isLocal = Boolean(local)
    const showTaskControl = supportsTaskManager(node, isLocal)
    useStorageViewPalette({
        nodeId: node.id,
        nodeName: node.name,
        local: isLocal,
        folderName,
        available: canShowStorage,
        open: openNodeStorage,
    })
    useInsightsPalette({
        nodeId: node.id,
        nodeName: node.name,
        local: isLocal,
        folderName,
        capabilities: node.capabilities,
        workloadOpen: Boolean(workload),
        openView: setView,
    })
    const graph = useRef<HTMLDivElement>(null)
    const configuredRefreshMs =
        node.refreshIntervalMs !== undefined ? node.refreshIntervalMs : remoteSample?.refreshIntervalMs
    const effectiveRefreshMs = isLocal
        ? localSnapshotIntervalMs(node.refreshIntervalMs)
        : (configuredRefreshMs ?? MONITOR_REFRESH_DEFAULT_MS)
    const sectionScope = {
        nodeId: node.id,
        nodeName: node.name,
        local: isLocal,
        platform: node.platform,
        capabilities: node.capabilities,
        paired,
        active,
        refreshIntervalMs: effectiveRefreshMs,
    }
    useEffect(() => {
        if (isLocal || !active) return
        const controller = new AbortController()
        let timer: ReturnType<typeof setTimeout>
        async function read() {
            const started = Date.now()
            try {
                const result = await monitor<Sample>('/nodes/' + node.id + '/live', 'GET', undefined, controller.signal)
                if (!controller.signal.aborted) {
                    setSample({ ...result, metrics: result.metrics.map(withCoreDisplayLabel) })
                    setError('')
                }
            } catch (e) {
                if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Could not load readings.')
            } finally {
                if (!controller.signal.aborted) {
                    timer = setTimeout(read, Math.max(0, Math.max(250, effectiveRefreshMs) - (Date.now() - started)))
                }
            }
        }
        void read()
        return () => {
            controller.abort()
            clearTimeout(timer)
        }
    }, [node.id, isLocal, effectiveRefreshMs, active])
    const pairedPing = usePairedPing(local ? paired?.nodeId : undefined, active, effectiveRefreshMs)
    const showPing = showsPing(isLocal, paired !== undefined)
    const readings = readingsWithPing(sample?.metrics ?? [], isLocal, pairedPing).filter(
        (reading) => !reading.key.startsWith('workload.'),
    )
    const hostReadings = readings.filter(({ key }) => !key.startsWith('storage.smart.'))
    const metrics = local ? hostReadings.map(withCoreDisplayLabel) : hostReadings
    const metric = metrics.find((m) => m.key === selected) || primary('cpu', metrics) || metrics[0]
    const sampleFresh = online(sample?.at ?? null, configuredRefreshMs)
    const isOnline = local ? local.status === 'collecting' && sampleFresh : online(node.lastSeen, configuredRefreshMs)
    const freshObservation = isOnline && sampleFresh && !error
    const activeBacklog = !isLocal ? (sample !== null ? sample.backlog : node.backlog) : undefined
    const backlogNotice = formatBacklogStatus(activeBacklog)
    const state = local
        ? isOnline
            ? 'Live'
            : { stopped: 'Paused', starting: 'Starting', collecting: 'Waiting', error: 'Unavailable' }[local.status]
        : isOnline
          ? 'Live'
          : node.lastSeen
            ? 'Offline'
            : 'Paired'
    const previousState = useRef<string | null>(null)
    const previousSample = useRef<Parameters<typeof sampleEvents>[0]>(null)
    useEffect(() => {
        const current = state
        if (previousState.current && previousState.current !== current) {
            const at = Date.now()
            eventHistory.record(node.id, {
                id: 'availability:' + at + ':' + current,
                kind: 'availability',
                at,
                message: 'Host availability observed: ' + previousState.current + ' → ' + current + '.',
            })
        }
        previousState.current = current
        if (!sample?.at || !freshObservation) {
            if (previousSample.current) previousSample.current = { ...previousSample.current, workloads: [] }
            return
        }
        const at = Date.parse(sample.at)
        if (!Number.isFinite(at) || (previousSample.current && at <= previousSample.current.at)) return
        const observation = {
            at,
            workloads: monitorWorkloads(sample.metrics.filter((m) => m.value === 0 || m.value === 1)),
        }
        const changes = sampleEvents(previousSample.current, observation, effectiveRefreshMs)
        if (changes.length) eventHistory.record(node.id, ...changes)
        previousSample.current = observation
    }, [sample, state, freshObservation, eventHistory, node.id, effectiveRefreshMs])
    const recordJob = useCallback(
        (job: NonNullable<WorkloadActions['job']>, name: string) => {
            const event = operationEvent(job, name, Date.now())
            if (event) eventHistory.record(node.id, event)
        },
        [eventHistory, node.id],
    )
    useEffect(() => {
        if (!active || isLocal) return
        const controller = new AbortController()
        monitor<unknown>('/nodes/' + node.id + '/drift', 'GET', undefined, controller.signal)
            .then((body) => eventHistory.record(node.id, ...parseDriftHostEvents(body)))
            .catch(() => undefined)
        return () => controller.abort()
    }, [active, isLocal, eventHistory, node.id])
    function zoomToEvent(start: number, end: number, from: number, to: number) {
        const duration = to - from
        const context = Math.max(15_000, Math.min(120_000, duration / 2))
        const nextStart = Math.max(start, from - context)
        const nextEnd = Math.min(end, to + context)
        if (nextEnd <= nextStart || (nextStart === start && nextEnd === end)) return
        onZoom({ from: new Date(nextStart).toISOString(), to: new Date(nextEnd).toISOString() })
    }

    const renderEvents = (
        start: number,
        end: number,
        gaps: MetricEventGap[] = [],
        historyStatus?: 'loading' | 'unavailable',
    ) => (
        <HostEvents
            history={eventHistory}
            includeAlerts
            host={node.id}
            hostLabel={node.name}
            start={start}
            end={end}
            gaps={gaps}
            metricKey={metric?.key}
            metricLabel={metric?.label}
            historyStatus={historyStatus}
            workloads={node.workloads ?? []}
            openWorkload={openWorkload}
            onZoomEvent={(from, to) => zoomToEvent(start, end, from, to)}
        />
    )
    const groups = Object.keys(groupNames) as Group[]
    const cores = metrics
        .filter((m) => /^cpu\.core\.\d+$/.test(m.key) && m.unit === '%')
        .sort((a, b) => Number(a.key.split('.').at(-1)) - Number(b.key.split('.').at(-1)))
    const pickCore = (key: string) => {
        setSelected(key)
        graph.current?.scrollIntoView({ block: 'nearest' })
    }
    const navigation = (
        <div className='host-view-toolbar'>
            <nav aria-label='Host views' className='host-view-nav'>
                {hostViews.map((tab) => {
                    if (tab === 'storage' && !canShowStorage) return null
                    const Icon = hostViewIcons[tab]
                    const selectedView = workload && view !== 'storage' ? 'workloads' : view
                    return (
                        <button
                            key={tab}
                            className={tab === 'workloads' ? 'host-view-workloads' : undefined}
                            type='button'
                            aria-pressed={selectedView === tab}
                            onClick={() =>
                                setView(
                                    tab,
                                    tab === 'storage' || (tab === 'overview' && view === 'storage')
                                        ? workload
                                        : undefined,
                                )
                            }
                        >
                            <Icon aria-hidden='true' />
                            {tab}
                        </button>
                    )
                })}
                <SectionViewTabs {...sectionScope} view={view} onSelect={(next) => setView(next)} />
            </nav>
            {!workload && !isLocal && <MetricsExport nodeId={node.id} local={false} sample={sample} range={range} />}
            {!workload && view === 'events' && (!metric || !Timeline) && (
                <TimeRangePicker value={range} onChange={onRangeChange} onZoomOut={onZoomOut} />
            )}
            {!workload && isLocal && <MetricsExport nodeId={node.id} local sample={sample} range={range} />}
        </div>
    )
    if (workload) {
        return (
            <div key={workload.id} className='motion-view'>
                {navigation}
                <WorkloadView
                    active={active}
                    key={workload.id}
                    node={node}
                    openWorkload={openWorkload}
                    item={workload}
                    showStorage={view === 'storage'}
                    openNodeStorage={canShowStorage ? openNodeStorage : undefined}
                    local={isLocal}
                    metrics={sample?.metrics ?? []}
                    current={freshObservation}
                    managementHostId={managementHostId}
                    signedIn={signedIn}
                    workloadActionsEnabled={workloadActionsEnabled}
                    refreshIntervalMs={effectiveRefreshMs}
                    liveSample={sample}
                    onObservedJob={recordJob}
                    quickAction={quickWorkloadAction}
                    range={range}
                    onRangeChange={onRangeChange}
                    onZoom={onZoom}
                    onZoomOut={onZoomOut}
                />
                <SectionPanels placement='workload' {...sectionScope} workload={workload} />
            </div>
        )
    }
    return (
        <div className='motion-view'>
            <div className='crumb'>
                <LuLayers />
                Workspace
                <LuChevronRight />
                {folderName || 'Ungrouped'}
            </div>
            <div className='node-heading'>
                <div>
                    <h1>{node.name}</h1>
                    <div className='node-meta'>
                        <span>
                            <LuMonitor />
                            {node.osVersion || node.platform}
                        </span>
                        {node.arch && <span>{node.arch}</span>}
                        {node.workload && (
                            <span>
                                <LuContainer />
                                {node.workload}
                            </span>
                        )}
                    </div>
                </div>
                <div className='flex shrink-0 flex-wrap items-center gap-2.5 pt-1'>
                    {showTaskControl && (
                        <button
                            type='button'
                            className='outline-btn'
                            onClick={() => openTaskManagerWindow(node, isLocal)}
                        >
                            <LuActivity className='size-3.5 text-primary' aria-hidden='true' />
                            <span>Task Manager</span>
                            <LuExternalLink className='size-3 text-muted-foreground' aria-hidden='true' />
                        </button>
                    )}
                    <span className={'live-state !mt-0 h-[34px]' + (isOnline ? ' online' : '')}>
                        <i className={'status-dot ' + (isOnline ? 'online' : '')} />
                        {state}
                    </span>
                    {backlogNotice && (
                        <span
                            role='status'
                            data-backlog-status='true'
                            className='inline-flex h-[34px] items-center rounded-full border border-border px-3 text-xs text-muted-foreground'
                        >
                            {backlogNotice}
                        </span>
                    )}
                </div>
            </div>
            {navigation}
            {view === 'overview' && (
                <div className='overview-title'>
                    <h2>Signal monitor</h2>
                    <span>
                        <LuRadio />
                        {formatRefreshInterval(effectiveRefreshMs)} ·{' '}
                        {sample?.at
                            ? 'Last sample ' +
                              clock(sample.at, false, effectiveRefreshMs < 1000) +
                              (sampleFresh ? '' : ' · Stale')
                            : 'Awaiting first sample'}
                    </span>
                </div>
            )}
            {error && (
                <p role='alert' className='inline-error'>
                    {error} Retrying…
                </p>
            )}
            <SectionViewPanel view={view} {...sectionScope} />
            {view === 'storage' && (
                <StorageView
                    active={active}
                    nodeId={node.id}
                    local={isLocal}
                    metrics={readings}
                    liveSample={sample}
                    current={freshObservation}
                    physicalDriveHealth={canShowStorage}
                    refreshIntervalMs={effectiveRefreshMs}
                    range={range}
                    onRangeChange={onRangeChange}
                    onZoom={onZoom}
                    onZoomOut={onZoomOut}
                />
            )}
            {view === 'events' && (
                <section aria-label='Events' className={metric && Timeline ? undefined : 'chart-card'}>
                    {metric && Timeline ? (
                        <Timeline
                            active={active}
                            nodeId={node.id}
                            local={isLocal}
                            metric={metric}
                            metrics={metrics}
                            refreshIntervalMs={effectiveRefreshMs}
                            liveSample={sample}
                            onSeries={setHistory}
                            range={range}
                            onRangeChange={onRangeChange}
                            onZoom={onZoom}
                            onZoomOut={onZoomOut}
                            renderEvents={renderEvents}
                            onMetricChange={setSelected}
                            onShowProcessesAt={
                                showTaskControl
                                    ? (timestampMs) =>
                                          openTaskManagerWindow(node, isLocal, {
                                              tab: 'history',
                                              at: new Date(timestampMs).toISOString(),
                                          })
                                    : undefined
                            }
                            markers={isLocal ? throttleMarkers : undefined}
                        />
                    ) : (
                        renderEvents(
                            timeRangeBounds(range).start,
                            timeRangeBounds(range).end,
                            [],
                            !metric || timeline === 'unavailable' ? 'unavailable' : 'loading',
                        )
                    )}
                </section>
            )}
            {view === 'overview' && (
                <>
                    <div className='monitor-console chart-card'>
                        <div className='main-trace' ref={graph}>
                            {metric && Timeline ? (
                                <Timeline
                                    active={active}
                                    nodeId={node.id}
                                    local={isLocal}
                                    showPing={showPing}
                                    metric={metric}
                                    metrics={metrics}
                                    refreshIntervalMs={effectiveRefreshMs}
                                    liveSample={sample}
                                    onSeries={setHistory}
                                    range={range}
                                    onRangeChange={onRangeChange}
                                    onZoom={onZoom}
                                    onZoomOut={onZoomOut}
                                    onMetricChange={setSelected}
                                    onShowProcessesAt={
                                        showTaskControl
                                            ? (timestampMs) =>
                                                  openTaskManagerWindow(node, isLocal, {
                                                      tab: 'history',
                                                      at: new Date(timestampMs).toISOString(),
                                                  })
                                            : undefined
                                    }
                                    markers={isLocal ? throttleMarkers : undefined}
                                />
                            ) : metric ? (
                                <div className='waiting-panel' role='status'>
                                    {timeline === 'unavailable'
                                        ? 'Chart unavailable. Reload to try again.'
                                        : 'Loading chart…'}
                                </div>
                            ) : (
                                <div className='waiting-panel'>
                                    <LuActivity />
                                    <h2>
                                        {local?.status === 'error'
                                            ? 'Local collector unavailable'
                                            : local?.status === 'stopped'
                                              ? 'Collection paused'
                                              : sample
                                                ? 'Waiting for the first sample'
                                                : 'Loading readings…'}
                                    </h2>
                                    {sample && !local && <p>The graph starts when this client sends a reading.</p>}
                                </div>
                            )}
                        </div>
                        <section className='channel-bank' aria-label='Sensor selection'>
                            <h3>Sensor channels</h3>
                            <div className='metric-strip'>
                                {overview.map((group) => {
                                    const m = primary(group, metrics)
                                    return (
                                        <MetricTile
                                            key={group}
                                            group={group}
                                            reading={m}
                                            history={history}
                                            refreshIntervalMs={effectiveRefreshMs}
                                            selected={group === metric?.group}
                                            onPick={() => m && setSelected(m.key)}
                                        />
                                    )
                                })}
                            </div>
                        </section>
                    </div>
                    {!isLocal && <EnergyCost nodeId={node.id} active={active} />}
                    {isLocal && (
                        <FrametimeChart
                            active={active}
                            liveSample={sample}
                            range={range}
                            refreshIntervalMs={effectiveRefreshMs}
                        />
                    )}
                    {metric?.group === 'cpu' && cores.length > 0 && (
                        <section className='cores'>
                            <div className='overview-title'>
                                <h2>CPU cores</h2>
                                <span>{cores.length} logical cores</span>
                            </div>
                            <div className='core-grid'>
                                {cores.map((core) => (
                                    <button
                                        key={core.key}
                                        className='core-cell'
                                        aria-pressed={metric?.key === core.key}
                                        aria-label={core.label + ' ' + fmt(core.value, core.unit)}
                                        onClick={() => pickCore(core.key)}
                                    >
                                        <span>{Number(core.key.split('.').at(-1)) + 1}</span>
                                        <b>{fmt(core.value, core.unit)}</b>
                                        <i
                                            aria-hidden='true'
                                            style={{ width: Math.min(100, Math.max(0, core.value || 0)) + '%' }}
                                        />
                                    </button>
                                ))}
                            </div>
                            <CpuCoreHeatmap
                                active={active}
                                nodeId={node.id}
                                local={isLocal}
                                cores={cores}
                                range={range}
                                onPickCore={pickCore}
                            />
                        </section>
                    )}
                    <SectionPanels placement='node' {...sectionScope} />
                    {metrics.length > 0 && (
                        <section className='sensors'>
                            <div className='overview-title'>
                                <h2>Sensor readings</h2>
                                <span>{metrics.length} total</span>
                            </div>
                            <div className='sensor-list'>
                                {groups.map((group) => {
                                    const list = metrics.filter((m) => m.group === group)
                                    return list.length ? (
                                        <SensorGroup
                                            key={group}
                                            group={group}
                                            list={list}
                                            selected={metric?.key}
                                            platform={node.platform}
                                            onPick={(key) => {
                                                setSelected(key)
                                                graph.current?.scrollIntoView({ block: 'nearest' })
                                            }}
                                        />
                                    ) : null
                                })}
                            </div>
                        </section>
                    )}
                </>
            )}
            {view === 'workloads' &&
                (() => {
                    const hostBranches = workloadHierarchy(node.workloads ?? [])
                    if (!hostBranches.length) return <p>No workloads reported by this host.</p>
                    const directChildren = hostBranches.flatMap((runtimeBranch) =>
                        runtimeBranch.children?.length
                            ? runtimeBranch.children.map((child) => ({
                                  id: child.item.id,
                                  label: child.label ?? child.item.name,
                                  item: child.item,
                              }))
                            : [
                                  {
                                      id: runtimeBranch.item.id,
                                      label: runtimeBranch.label ?? runtimeBranch.item.name,
                                      item: runtimeBranch.item,
                                  },
                              ],
                    )
                    const leafChildren = hostBranches.flatMap((b) =>
                        collectWorkloadLeaves(b).map((leaf) => ({
                            id: leaf.item.id,
                            label: leaf.label,
                            item: leaf.item,
                        })),
                    )
                    if (!directChildren.length) return null
                    return (
                        <WorkloadCharts
                            active={active}
                            key={`${node.id}:host`}
                            nodeId={node.id}
                            openWorkload={openWorkload}
                            enclosingId='host'
                            enclosingName={node.name}
                            local={isLocal}
                            directChildren={directChildren}
                            leafChildren={leafChildren}
                            refreshIntervalMs={effectiveRefreshMs}
                            liveSample={sample}
                            range={range}
                            onRangeChange={onRangeChange}
                            onZoom={onZoom}
                            onZoomOut={onZoomOut}
                        />
                    )
                })()}
        </div>
    )
}
export const localSnapshotIntervalMs = (configuredIntervalMs?: number | null) => {
    return Math.max(250, configuredIntervalMs ?? MONITOR_REFRESH_LOCAL_DEFAULT_MS)
}

export default function Dashboard() {
    const search = useSearchParams()
    const [hostView, setHostView] = useState<HostView>('overview')
    const [fleetOpen, setFleetOpen] = useState(search.get('view') === 'fleet')
    const { data: session, isPending } = useSession(),
        router = useRouter()
    const user = session?.user.id
    const [journal, setJournal] = useState(() => ({ user, history: workspaceHostEventHistory(user) }))
    if (journal.user !== user) setJournal({ user, history: workspaceHostEventHistory(user) })
    const inbox = useAlertInbox(user, isDesktop || Boolean(user))
    useEffect(() => {
        if ((!isDesktop && !user) || journal.user !== user) return
        for (const incident of inbox) {
            const id = JSON.stringify([incident.rule, incident.opened])
            journal.history.record(incident.id, {
                id: 'alert:open:' + id,
                at: incident.opened,
                kind: 'alert',
                message: 'Firing · ' + incident.body,
                ...(incident.data && { data: incident.data }),
            })
            if (incident.resolved)
                journal.history.record(incident.id, {
                    id: 'alert:close:' + id,
                    at: incident.resolved,
                    kind: 'alert',
                    message: 'Resolved · ' + (incident.resolution ?? incident.title),
                })
        }
    }, [inbox, journal, user])
    const pathname = usePathname()
    const localStatus = useCollectorStatus(user)
    const localId = localStatus?.nodeId
    const preferences = useDesktopPreferences(user)
    const localRefreshIntervalMs = preferences.localRefreshIntervalMs
    const collectorPaused = useLocalCollectionPaused(user)
    const snapshotInterval = localSnapshotIntervalMs(localRefreshIntervalMs)
    const polling = useWorkspaceVisibility()
    const [localSnapshot, setLocalSnapshot] = useState<LocalSnapshot | undefined>(() =>
        isDesktop ? recallLocalSnapshot(window.sessionStorage) : undefined,
    )
    useEffect(() => {
        const platform = desktopPlatform()
        if (!platform || !polling) return
        let active = true
        let timer: ReturnType<typeof setTimeout>
        async function read() {
            const started = Date.now()
            try {
                const snapshot = await platform!.localSnapshot()
                rememberLocalSnapshot(window.sessionStorage, snapshot)
                if (active) setLocalSnapshot((previous) => nextLocalSnapshot(previous, snapshot))
            } catch {
                // Retry the local bridge after a renderer or collector restart.
            } finally {
                if (active) {
                    timer = setTimeout(read, Math.max(0, snapshotInterval - (Date.now() - started)))
                }
            }
        }
        void read()
        return () => {
            active = false
            clearTimeout(timer)
        }
    }, [snapshotInterval, polling])
    const [ranges, setRanges] = useState<MonitorHistoryRange[]>(() => [readViewRange(search)])
    const range = ranges[ranges.length - 1]
    const [workspace, setWorkspace] = useState<{ account: string; tree: Tree; summary: boolean } | null>(null)
    const [treeError, setTreeError] = useState<{ account: string; message: string; rateLimited: boolean } | null>(null)
    const [selected, setSelected] = useState('')
    const [workloadSelection, setWorkloadSelection] = useState<{
        nodeId: string
        item: WorkloadTarget
        quickAction?: { operation: WorkloadOperation }
    }>()
    const [editor, setEditor] = useState<{ value: Editor; open: boolean; key: number }>(),
        [mobile, setMobile] = useState(false)
    const [nodeToRemove, setNodeToRemove] = useState<NodeInfo | null>(null)
    const [removingNode, setRemovingNode] = useState(false)
    const [sidebarWidth, setSidebarWidth] = useState<number | null>(null)
    const [resizingSidebar, setResizingSidebar] = useState(false)
    const main = useRef<HTMLDivElement>(null)
    const refreshWorkspace = useRef<(() => void) | null>(null)
    const deletingFolders = useRef(new Set<string>())
    const deletingNodes = useRef(new Set<string>())
    useEffect(() => {
        setSidebarWidth(readSavedSidebarWidth(window.innerWidth))
        const onResize = () => {
            setSidebarWidth((current) => (current == null ? null : clampSidebarWidth(current, window.innerWidth)))
        }
        window.addEventListener('resize', onResize)
        return () => window.removeEventListener('resize', onResize)
    }, [])
    const tree = user && workspace?.account === user ? workspace.tree : null
    const local = isDesktop
        ? (localSnapshot ?? {
              node: { name: 'This machine', platform: desktopPlatform()?.platform ?? '' },
              sample: { at: null, metrics: [] },
              status: collectorPaused ? 'stopped' : 'starting',
          })
        : undefined
    const localTemperature = local?.sample.metrics.find((m) => m.group === 'temperature' && m.value !== null)
    const localNode: NodeInfo | undefined = local && {
        ...local.node,
        id: localNodeId,
        folderId: null,
        position: 0,
        refreshIntervalMs: localRefreshIntervalMs,
        readings: {
            temperature:
                localTemperature?.value != null ? { value: localTemperature.value, unit: localTemperature.unit } : null,
            power: null,
            storage: null,
            network: null,
            system: null,
        },
        utilization: {
            cpu: local.sample.metrics.find((m) => m.key === 'cpu.usage')?.value ?? null,
            gpu: local.sample.metrics.find((m) => m.key === 'gpu.usage')?.value ?? null,
            memory: local.sample.metrics.find((m) => m.key === 'memory.usage')?.value ?? null,
        },
        workloads: monitorWorkloads(local.sample.metrics),
        sampleAt: local.sample.at,
        lastSeen: local.status === 'collecting' ? local.sample.at : null,
    }
    const { hostname, platform, arch } = local?.node ?? { platform: '' }
    const visibleNodes = useMemo(() => deduplicateMonitorNodes(tree?.nodes ?? [], localId), [localId, tree])
    const visibleTree = useMemo(() => (tree ? { ...tree, nodes: visibleNodes } : null), [tree, visibleNodes])
    const localNodeIds = useMemo(() => {
        if (!isDesktop) return new Set<string>()
        const ids = (tree?.nodes ?? [])
            .filter((registered) => matchesDesktopHost(registered, { hostname, platform, arch }))
            .map(({ id }) => id)
        if (localId) ids.push(localId)
        return new Set(ids)
    }, [arch, hostname, localId, platform, tree])
    const pairedHost = useMemo((): PairedHost | undefined => {
        const pairedId = localId ?? [...localNodeIds][0]
        const paired = tree?.nodes.find(({ id }) => id === pairedId)
        return paired && { nodeId: paired.id, capabilities: paired.capabilities }
    }, [localId, localNodeIds, tree])
    const storageKey = 'nodestats:selected:' + user
    const receiveWorkspace = useEffectEvent((account: string, summary: boolean, result: Tree) => {
        if (account !== user || summary !== fleetOpen) return
        setWorkspace({ account, tree: result, summary })
        setTreeError(null)
        setSelected((previous) => {
            const wanted = previous || localStorage.getItem(storageKey) || ''
            if (isDesktop && (!wanted || wanted === localNodeId || wanted === localId)) return localNodeId
            return (isDesktop && wanted === localNodeId) || result.nodes.some((n) => n.id === wanted) ? wanted : ''
        })
    })
    const remoteNodes = useMemo(
        () => visibleNodes.filter(({ id }) => !localNodeIds.has(id)),
        [localNodeIds, visibleNodes],
    )
    useEffect(() => {
        if (!user || !polling) return
        const poller = createWorkspaceTreePoller({
            account: user,
            visible: () => !document.hidden,
            read: (signal) => monitor<Tree>(workspaceTreePath(fleetOpen), 'GET', undefined, signal),
            onTree: (result) => receiveWorkspace(user, fleetOpen, result),
            onError: (error) => {
                const rateLimited = error instanceof ApiError && error.kind === 'rate-limited'
                setTreeError({
                    account: user,
                    message: rateLimited
                        ? 'Workspace refresh is paused temporarily. Retrying automatically…'
                        : error instanceof Error
                          ? error.message
                          : 'Could not load nodes.',
                    rateLimited,
                })
            },
        })
        refreshWorkspace.current = poller.refresh
        document.addEventListener('visibilitychange', poller.updateVisibility)
        window.addEventListener('focus', poller.updateVisibility)
        poller.updateVisibility()
        return () => {
            refreshWorkspace.current = null
            document.removeEventListener('visibilitychange', poller.updateVisibility)
            window.removeEventListener('focus', poller.updateVisibility)
            poller.stop()
        }
    }, [user, fleetOpen, polling])
    const appliedLocation = useRef('')
    const sensor = search.get('sensor') || 'cpu.usage'
    const folderFilter = search.get('folder') || ''
    function storeQuery(url: URL) {
        appliedLocation.current = storageKey + '?' + url.searchParams.toString()
        window.history.replaceState(null, '', url.pathname + url.search + url.hash)
    }
    function editLocation(key: string, value: string) {
        const url = new URL(window.location.href)
        if (node && !fleetOpen) url.searchParams.set('node', node.id)
        else url.searchParams.delete('node')
        url.searchParams.set('view', fleetOpen ? 'fleet' : hostView)
        if (value) url.searchParams.set(key, value)
        else url.searchParams.delete(key)
        storeQuery(url)
    }
    function changeRanges(next: MonitorHistoryRange[]) {
        const url = new URL(window.location.href)
        if (node) url.searchParams.set('node', node.id)
        writeViewRange(url.searchParams, next[next.length - 1])
        storeQuery(url)
        setRanges(next)
    }
    function currentView() {
        const params = new URLSearchParams(window.location.search)
        if (node) params.set('node', node.id)
        params.set('view', fleetOpen ? 'fleet' : hostView)
        params.set('sensor', sensor)
        writeViewRange(params, range)
        return params
    }
    function saveLocation(nodeId: string | undefined, view: HostView | 'fleet', item?: WorkloadTarget) {
        const url = new URL(window.location.href)
        if (nodeId !== selected) url.searchParams.delete('sensor')
        if (nodeId && view !== 'fleet') url.searchParams.set('node', nodeId)
        else url.searchParams.delete('node')
        url.searchParams.set('view', view)
        if (item) url.searchParams.set('workload', item.id)
        else url.searchParams.delete('workload')
        appliedLocation.current = storageKey + '?' + url.searchParams.toString()
        window.history.replaceState(null, '', url.pathname + url.search + url.hash)
    }
    function select(id: string, item?: WorkloadTarget, operation?: WorkloadOperation, view: HostView = 'overview') {
        saveLocation(id, view, item)
        setFleetOpen(false)
        setHostView(view)
        setWorkloadSelection(
            item ? { nodeId: id, item, quickAction: operation ? { operation } : undefined } : undefined,
        )
        setSelected(id)
        localStorage.setItem(storageKey, id)
        setMobile(false)
        main.current?.scrollTo({ top: 0, behavior: 'instant' })
    }
    useEffect(() => {
        const query = search.toString()
        // The router can still expose the previous query after replaceState.
        if (query !== new URLSearchParams(window.location.search).toString()) return
        const locationKey = storageKey + '?' + query
        if (appliedLocation.current === locationKey) return
        const node = search.get('node')
        if (search.get('view') === 'fleet') {
            appliedLocation.current = locationKey
            setRanges([readViewRange(search)])
            setFleetOpen(true)
            return
        }
        if (
            (isDesktop && node === localNodeId) ||
            (node && (localNodeIds.has(node) || tree?.nodes.some(({ id }) => id === node)))
        ) {
            const next = isDesktop && node && localNodeIds.has(node) ? localNodeId : node
            const workloadId = search.get('workload')
            const workloads =
                next === localNodeId ? localNode?.workloads : tree?.nodes.find((n) => n.id === next)?.workloads
            if (workloadId && next === localNodeId && !localSnapshot?.sample.at) return
            const item = workloadId && findWorkload(workloadHierarchy(workloads ?? []), workloadId)
            setWorkloadSelection(item ? { nodeId: next, item } : undefined)
            appliedLocation.current = locationKey
            setRanges([readViewRange(search)])
            const requested = search.get('view')
            setFleetOpen(requested === 'fleet')
            setHostView(resolveHostView(requested))
            setSelected(next)
            localStorage.setItem(storageKey, next)
        } else if (!isPending && search.get('connect') === '1') {
            if (user) {
                setEditor((previous) => ({ value: { kind: 'pair' }, open: true, key: (previous?.key ?? 0) + 1 }))
                router.replace(pathname)
            } else if (isDesktop) {
                router.replace(connectNodeLoginPath)
            }
        }
    }, [router, search, storageKey, tree, user, localNodeIds, isPending, localNode, localSnapshot?.sample.at, pathname])
    async function moved(path: string, body: unknown) {
        try {
            await monitor(path, 'PATCH', body)
            refreshWorkspace.current?.()
        } catch (e) {
            toast.error(e instanceof Error ? e.message : 'Could not move item.')
        }
    }
    function onMove(node: NodeInfo, folderId: string | null, position: number) {
        void moved('/nodes/' + node.id, { folderId, position })
    }
    function onFolderMove(folder: Folder, position: number) {
        void moved('/folders/' + folder.id, { position })
    }
    async function onFolderDelete(folder: Folder) {
        if (deletingFolders.current.has(folder.id)) return
        deletingFolders.current.add(folder.id)
        const movedNodes = (visibleTree?.nodes ?? []).filter(
            (n) => n.folderId === folder.id && !localNodeIds.has(n.id),
        ).length
        try {
            await monitor('/folders/' + folder.id, 'DELETE')
            setEditor((current) =>
                current?.open && current.value.kind === 'folder' && current.value.folder?.id === folder.id
                    ? { ...current, open: false }
                    : current,
            )
            refreshWorkspace.current?.()
            toast.success(folderDeletedMessage(movedNodes))
        } catch (e) {
            toast.error(e instanceof Error ? e.message : 'Could not delete folder.')
        } finally {
            deletingFolders.current.delete(folder.id)
        }
    }
    async function onNodeDelete(targetNode: NodeInfo) {
        if (deletingNodes.current.has(targetNode.id)) return
        deletingNodes.current.add(targetNode.id)
        setRemovingNode(true)
        try {
            await monitor('/nodes/' + targetNode.id, 'DELETE')
            setEditor((current) =>
                current?.open &&
                (current.value.kind === 'node' || current.value.kind === 'refresh') &&
                current.value.node.id === targetNode.id
                    ? { ...current, open: false }
                    : current,
            )
            setWorkloadSelection((current) => (current?.nodeId === targetNode.id ? undefined : current))
            if (localStorage.getItem(storageKey) === targetNode.id) localStorage.removeItem(storageKey)
            setNodeToRemove(null)
            refreshWorkspace.current?.()
            toast.success(`${targetNode.name} removed from your account.`)
        } catch (e) {
            toast.error(e instanceof Error ? e.message : 'Could not remove node.')
        } finally {
            setRemovingNode(false)
            deletingNodes.current.delete(targetNode.id)
        }
    }
    async function saveNodeRefresh(targetNode: NodeInfo, intervalMs: number | null, isLocalNode: boolean) {
        if (isLocalNode) {
            saveDesktopPreferences(user, { ...preferences, localRefreshIntervalMs: intervalMs })
            await desktopPlatform()?.setLocalRefreshInterval?.(intervalMs)
            if (user) {
                const pairedId = localId ?? [...localNodeIds][0]
                if (pairedId) {
                    await monitor('/nodes/' + pairedId, 'PATCH', { refreshIntervalMs: intervalMs })
                    refreshWorkspace.current?.()
                }
            }
            return
        }
        setWorkspace((current) =>
            current && current.account === user
                ? {
                      ...current,
                      tree: {
                          ...current.tree,
                          nodes: current.tree.nodes.map((item) =>
                              item.id === targetNode.id ? { ...item, refreshIntervalMs: intervalMs } : item,
                          ),
                      },
                  }
                : current,
        )
        await monitor('/nodes/' + targetNode.id, 'PATCH', { refreshIntervalMs: intervalMs })
        notifyNodeRefreshChange(targetNode.id, intervalMs)
        refreshWorkspace.current?.()
    }
    async function onNodeRefresh(targetNode: NodeInfo, intervalMs: number | null, isLocalNode: boolean) {
        try {
            await saveNodeRefresh(targetNode, intervalMs, isLocalNode)
            const label = formatRefreshInterval(
                intervalMs ?? (isLocalNode ? MONITOR_REFRESH_LOCAL_DEFAULT_MS : MONITOR_REFRESH_DEFAULT_MS),
            )
            toast.success(
                intervalMs == null
                    ? `${targetNode.name} refresh set to Auto (${label}).`
                    : `${targetNode.name} refresh set to ${label}.`,
            )
        } catch (e) {
            toast.error(e instanceof Error ? e.message : 'Could not update refresh rate.')
        }
    }
    const remoteNode = localNodeIds.has(selected) ? undefined : visibleNodes.find((n) => n.id === selected)
    const machine = localNode
    const node = remoteNode ?? machine ?? visibleNodes[0]
    const viewingLocal = node?.id === localNodeId
    const workspaceError = treeError?.account === user ? treeError : null
    const activeWorkload = workloadSelection?.nodeId === node?.id ? workloadSelection : undefined
    const workload = activeWorkload
        ? (findWorkload(workloadHierarchy(node?.workloads ?? []), activeWorkload.item.id) ?? activeWorkload.item)
        : undefined
    const edit = (e: Editor) => {
        setMobile(false)
        if (!user && e.kind !== 'refresh') {
            if (e.kind === 'pair') router.push(connectNodeLoginPath)
            return
        }
        setEditor((previous) => ({ value: e, open: true, key: (previous?.key ?? 0) + 1 }))
    }
    useWorkspacePalette({
        account: user ?? null,
        machine,
        remoteNodes,
        folders: visibleTree?.folders ?? [],
        localWorkloadControl: preferences.workloadManagement,
        localTaskControl: preferences.taskManagement,
        navigation: {
            openNode: (id) => select(id),
            openNodeView: (id, view) => select(id, undefined, undefined, view),
            openWorkload: (id, item) => select(id, item),
            runWorkloadAction: (id, item, operation) => select(id, item, operation),
            openTaskManager: openTaskManagerWindow,
            openFleet: () => {
                saveLocation(node?.id, 'fleet')
                setFleetOpen(true)
            },
            connectNode: () => edit({ kind: 'pair' }),
        },
    })
    useMemoryGrowthPalette({
        account: user ?? null,
        nodes: remoteNodes,
        navigation: { openNode: (id) => select(id), openWorkload: (id, item) => select(id, item) },
    })
    if (!user && !isDesktop)
        return (
            <div className='loading-pane' role='status'>
                Opening workspace…
            </div>
        )
    return (
        <div
            className={'workspace' + (resizingSidebar ? ' resizing-sidebar' : '')}
            data-workspace-hidden={!polling ? '' : undefined}
            style={sidebarWidth != null ? ({ '--sidebar-width': `${sidebarWidth}px` } as CSSProperties) : undefined}
        >
            <Sidebar
                tree={visibleTree || emptyTree}
                selected={node?.id || ''}
                local={machine}
                localNodeIds={localNodeIds}
                canEdit={Boolean(user)}
                localWorkloadActionsEnabled={Boolean(user) && preferences.workloadManagement}
                onSelect={(id) => select(id)}
                onOpenTasks={(targetNode, isLocalNode) => openTaskManagerWindow(targetNode, isLocalNode)}
                workload={workload}
                onWorkloadSelect={select}
                onEdit={edit}
                onNodeRefresh={(targetNode, intervalMs, isLocalNode) =>
                    void onNodeRefresh(targetNode, intervalMs, isLocalNode)
                }
                onNodeDelete={(targetNode) => setNodeToRemove(targetNode)}
                onMove={onMove}
                onFolderMove={onFolderMove}
                onFolderDelete={(folder) => void onFolderDelete(folder)}
                mobile={mobile}
                close={() => setMobile(false)}
                sidebarWidth={sidebarWidth}
                resizing={resizingSidebar}
                onSidebarWidthChange={(next, persist) => {
                    setSidebarWidth(next)
                    if (persist) writeSavedSidebarWidth(next)
                }}
                onSidebarWidthReset={() => {
                    setSidebarWidth(null)
                    writeSavedSidebarWidth(null)
                }}
                onSidebarResizingChange={setResizingSidebar}
            />
            <div className='workspace-main' ref={main}>
                <button className='node-switch outline-btn' onClick={() => setMobile(true)}>
                    <LuPanelLeftOpen />
                    Nodes
                </button>
                {workspaceError?.rateLimited ? (
                    <p className='inline-error' role='status'>
                        {workspaceError.message}
                    </p>
                ) : (
                    workspaceError &&
                    !viewingLocal && (
                        <p className='inline-error' role='alert'>
                            {workspaceError.message} Retrying…
                        </p>
                    )
                )}
                <nav aria-label='Workspace views' className='workspace-view-toolbar'>
                    <button
                        type='button'
                        className='outline-btn'
                        aria-pressed={fleetOpen}
                        onClick={() => {
                            saveLocation(node?.id, fleetOpen ? hostView : 'fleet', fleetOpen ? workload : undefined)
                            setFleetOpen(!fleetOpen)
                        }}
                    >
                        Fleet view
                    </button>
                    <Link href='/prometheus' className='outline-btn'>
                        Prometheus
                    </Link>
                    {user && (
                        <Link href={compareEntryHref(viewingLocal ? undefined : node?.id)} className='outline-btn'>
                            Compare
                        </Link>
                    )}
                    <SavedViews
                        key={storageKey}
                        account={JSON.stringify([isDesktop ? 'desktop' : 'web', user ?? null])}
                        user={user}
                        current={currentView}
                        restore={(query) => {
                            const params = new URLSearchParams(viewQuery(new URLSearchParams(query)))
                            const target = params.get('node')
                            if (
                                target &&
                                !(isDesktop && target === localNodeId) &&
                                !visibleNodes.some((n) => n.id === target)
                            ) {
                                toast.error('The saved host is unavailable in this workspace.')
                                return
                            }
                            appliedLocation.current = ''
                            window.history.pushState(null, '', pathname + '?' + params)
                        }}
                    />
                </nav>
                {fleetOpen && (
                    <label className='my-2 flex items-center gap-2 text-sm'>
                        Host group
                        <select
                            className='outline-btn'
                            value={folderFilter}
                            onChange={(e) => editLocation('folder', e.target.value)}
                        >
                            <option value=''>All groups</option>
                            <option value='ungrouped'>Ungrouped</option>
                            {visibleTree?.folders.map((f) => (
                                <option key={f.id} value={f.id}>
                                    {f.name}
                                </option>
                            ))}
                        </select>
                    </label>
                )}
                {fleetOpen ? (
                    <Fleet
                        inbox={inbox}
                        loading={Boolean(user) && (!visibleTree || !workspace?.summary)}
                        nodes={(machine ? [machine, ...remoteNodes] : remoteNodes).filter(
                            (n) => !folderFilter || (n.folderId ?? 'ungrouped') === folderFilter,
                        )}
                        select={select}
                    />
                ) : node ? (
                    <NodeView
                        key={JSON.stringify([user, node.id, viewingLocal])}
                        selected={sensor}
                        setSelected={(key) => editLocation('sensor', key)}
                        view={hostView}
                        setView={(next, item) => {
                            if (!item) setWorkloadSelection(undefined)
                            saveLocation(node.id, next, item)
                            setHostView(next)
                        }}
                        openNodeStorage={() => select(node.id, undefined, undefined, 'storage')}
                        eventHistory={journal.history}
                        openWorkload={(item) =>
                            select(node.id, item, undefined, hostView === 'storage' ? 'storage' : 'overview')
                        }
                        node={node}
                        local={viewingLocal ? local : undefined}
                        paired={viewingLocal ? pairedHost : undefined}
                        active={polling}
                        workload={workload}
                        quickWorkloadAction={activeWorkload?.quickAction}
                        managementHostId={viewingLocal ? localId : node.id}
                        signedIn={Boolean(user)}
                        workloadActionsEnabled={Boolean(user) && (!viewingLocal || preferences.workloadManagement)}
                        range={range}
                        onRangeChange={(next) => changeRanges([next])}
                        onZoom={(next) => changeRanges([...ranges, next])}
                        onZoomOut={ranges.length > 1 ? () => changeRanges(ranges.slice(0, -1)) : undefined}
                        folderName={
                            node.id === machine?.id
                                ? 'This machine'
                                : visibleTree?.folders.find((f) => f.id === node.folderId)?.name
                        }
                    />
                ) : !visibleTree ? (
                    <div className='loading-pane'>Loading nodes…</div>
                ) : (
                    <Empty connect={() => edit({ kind: 'pair' })} />
                )}
            </div>
            {(user || editor?.value.kind === 'refresh') && editor && (
                <EditorDialog
                    key={editor.key}
                    editor={editor.value}
                    open={editor.open}
                    tree={visibleTree || emptyTree}
                    close={() => setEditor((current) => current && { ...current, open: false })}
                    onSaveRefresh={saveNodeRefresh}
                    done={async (result) => {
                        if (result?.nodeId) select(result.nodeId)
                        if (user && editor.value.kind !== 'refresh') refreshWorkspace.current?.()
                        toast.success(
                            result?.deletedFolder
                                ? folderDeletedMessage(result.deletedFolder.movedNodes)
                                : result?.nodeId
                                  ? 'Node connected.'
                                  : editor.value.kind === 'refresh'
                                    ? 'Refresh rate updated.'
                                    : editor.value.kind === 'folder' && !editor.value.folder
                                      ? 'Folder created.'
                                      : 'Changes saved.',
                        )
                    }}
                />
            )}
            <AlertDialog
                open={nodeToRemove !== null}
                onOpenChange={(open) => {
                    if (!open && !removingNode) setNodeToRemove(null)
                }}
            >
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Remove {nodeToRemove?.name}?</AlertDialogTitle>
                        <AlertDialogDescription>
                            This unpairs {nodeToRemove?.name} from your account and deletes its saved history. You can
                            reconnect it anytime with a new pairing code.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel disabled={removingNode}>Cancel</AlertDialogCancel>
                        <AlertDialogAction
                            variant='destructive'
                            disabled={removingNode}
                            onClick={(event) => {
                                event.preventDefault()
                                if (nodeToRemove) void onNodeDelete(nodeToRemove)
                            }}
                        >
                            {removingNode ? 'Removing…' : 'Remove node'}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </div>
    )
}
