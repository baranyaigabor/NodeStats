'use client'
import ChartMetricsExport from './ChartMetricsExport'

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import {
    Area,
    AreaChart,
    Bar,
    BarChart,
    CartesianGrid,
    Cell,
    ResponsiveContainer,
    Tooltip,
    XAxis,
    YAxis,
} from 'recharts'
import { LuCheck, LuFolderPlus, LuLayers, LuPencil, LuPlus, LuTrash2, LuX } from 'react-icons/lu'
import {
    MONITOR_REFRESH_DEFAULT_MS,
    MONITOR_REFRESH_LOCAL_DEFAULT_MS,
    type MonitorHistoryRange,
    type MonitorSeries,
} from '@fullstack-starter/shared'
import { desktopPlatform } from '@/lib/native/desktop'
import { clock, colors, fmt, monitor, type Sample } from './data'
import ChartZoom, { type ChartTimeZoom } from './ChartZoom'
import TimeRangePicker from './TimeRangePicker'
import { appendLiveSamplePoint, type LiveSamplePoint } from './Timeline'
import { historyKeyBatches } from './monitor-queries'
import { isLiveRange, timeRangeBounds, zoomOutTimeRange } from './timeRange'
import type { WorkloadTarget } from './workload-hierarchy'
import { buildAxis, extentOf, type AxisSpec } from './chart-axis'
import { topConsumerHeight, topConsumerRows } from './top-consumers'
import { STOPPED_LABEL, isStopped, rankSeries } from './workload-series'
import { collectChildRows, firstValue, type ChartRow } from './child-rows'
import { NETWORK_DIRECTIONS, childNetworkKeys, combineNetwork, type NetworkDirection } from './workload-network'

export const WORKLOAD_SERIES_PALETTE = [
    '#ff8248',
    '#63e0a2',
    '#8bbbe9',
    '#f5c451',
    '#b8a8ef',
    '#ef6f8e',
    '#57d9d4',
    '#f29c6b',
    '#9ad96c',
    '#c69ef5',
    '#6fa8ff',
    '#f082ac',
    '#e3d078',
    '#7ad4b5',
    '#d99373',
    '#8296f5',
] as const

export type WorkloadChildEntry = {
    id: string
    label: string
    item: WorkloadTarget
}

export type CustomWorkloadGroup = {
    id: string
    name: string
    color: string
    memberIds: string[]
}

const GROUPS_STORAGE_PREFIX = 'nodestats:workload-groups:'

export function workloadGroupsStorageKey(nodeId: string, enclosingId: string) {
    return `${GROUPS_STORAGE_PREFIX}${nodeId}:${enclosingId}`
}

export function readCustomWorkloadGroups(storageKey: string): CustomWorkloadGroup[] {
    if (typeof window === 'undefined') return []
    try {
        const raw = window.localStorage.getItem(storageKey)
        if (!raw) return []
        const parsed = JSON.parse(raw)
        if (!Array.isArray(parsed)) return []
        return parsed
            .filter(
                (item): item is CustomWorkloadGroup =>
                    Boolean(item) &&
                    typeof item.id === 'string' &&
                    typeof item.name === 'string' &&
                    typeof item.color === 'string' &&
                    Array.isArray(item.memberIds),
            )
            .map((item) => ({
                id: item.id,
                name: item.name.slice(0, 64),
                color: item.color,
                memberIds: item.memberIds.filter((id): id is string => typeof id === 'string'),
            }))
    } catch {
        return []
    }
}

export function saveCustomWorkloadGroups(storageKey: string, groups: CustomWorkloadGroup[]) {
    if (typeof window === 'undefined') return
    try {
        window.localStorage.setItem(storageKey, JSON.stringify(groups))
    } catch {
        // Ignore storage quota errors.
    }
}

export type SeriesDescriptor = {
    id: string
    label: string
    color: string
    last: number | null
    /** The workload does not run, so it has no reading and is drawn as a gap. */
    stopped?: boolean
}

/** Axis of a CPU chart: the values are cores, the labels are percent of one core. */
const CPU_AXIS: AxisSpec = { unit: '%', factor: 100 }
const BYTES_AXIS: AxisSpec = { unit: 'B' }
const NETWORK_AXIS: AxisSpec = { unit: 'B/s' }
const NETWORK_EMPTY =
    'No network rates yet. Stopped containers, host network containers and agents without network metrics report none.'
/** Height of the hint line under the top consumers bars, and of the chart card when there is no bar. */
const BAR_HINT_PX = 28
const EMPTY_BAR_PX = 240

function formatCpuPercent(cores: number | null | undefined) {
    if (cores == null || !Number.isFinite(cores)) return '—'
    const pct = cores * 100
    if (pct >= 100) return `${Math.round(pct)}%`
    if (pct >= 10) return `${pct.toFixed(1)}%`
    return `${pct.toFixed(2)}%`
}

function formatMemoryValue(bytes: number | null | undefined) {
    if (bytes == null || !Number.isFinite(bytes)) return '—'
    return fmt(bytes, 'B')
}

function formatNetworkRate(rate: number | null | undefined) {
    return fmt(rate, 'B/s')
}

export function buildGroupedSeries(
    rows: readonly ChartRow[],
    children: readonly WorkloadChildEntry[],
    groups: readonly CustomWorkloadGroup[],
    includeOthers: boolean,
    pageScoped = false,
): { series: SeriesDescriptor[]; rows: ChartRow[] } {
    const visibleIds = new Set(children.map((c) => c.id))
    const groupedIds = new Set<string>()
    const defs: { id: string; label: string; color: string; members: string[] }[] = groups.map((group) => {
        for (const id of group.memberIds) groupedIds.add(id)
        const members = pageScoped ? group.memberIds.filter((id) => visibleIds.has(id)) : group.memberIds
        return {
            id: `group:${group.id}`,
            label: pageScoped
                ? group.name + ' (' + members.length + '/' + group.memberIds.length + ' members)'
                : group.name,
            color: group.color,
            members,
        }
    })
    if (includeOthers) {
        const remaining = children.filter((child) => !groupedIds.has(child.id)).map((child) => child.id)
        if (remaining.length > 0) {
            defs.push({
                id: 'group:__others__',
                label: pageScoped ? 'Others on this page' : 'Others',
                color: '#f5c451',
                members: remaining,
            })
        }
    }
    const lastById = new Map<string, number>()
    const groupedRows: ChartRow[] = rows.map((row) => {
        const next: ChartRow = { at: row.at, t: row.t }
        for (const def of defs) {
            let sum = 0
            let observedMembers = 0
            for (const memberId of def.members) {
                const value = row[memberId]
                if (typeof value === 'number' && Number.isFinite(value)) {
                    sum += value
                    observedMembers++
                }
            }
            const complete = observedMembers > 0 && observedMembers === def.members.length
            next[def.id] = complete ? sum : null
            if (complete) lastById.set(def.id, sum)
        }
        return next
    })
    const series: SeriesDescriptor[] = defs
        .map((def) => ({
            id: def.id,
            label: def.label,
            color: def.color,
            last: lastById.get(def.id) ?? null,
        }))
        .sort((a, b) => (b.last ?? -Infinity) - (a.last ?? -Infinity))
    return { series, rows: groupedRows }
}

function seriesColor(index: number) {
    return WORKLOAD_SERIES_PALETTE[index % WORKLOAD_SERIES_PALETTE.length]!
}

const workloadTooltipWrapper = { position: 'fixed', inset: 0, pointerEvents: 'none', zIndex: 50 } as const

function WorkloadTooltip({
    chartRef,
    x,
    y,
    children,
}: {
    chartRef: RefObject<SVGSVGElement | null>
    x: number
    y: number
    children: ReactNode
}) {
    const tooltipRef = useRef<HTMLDivElement>(null)

    useLayoutEffect(() => {
        const chart = chartRef.current
        const tooltip = tooltipRef.current
        if (!chart || !tooltip) return

        const update = () => {
            const gap = 8
            const chartBounds = chart.getBoundingClientRect()
            const { clientWidth, clientHeight } = document.documentElement
            const scale = Math.min(1, Math.max(0, clientHeight - gap * 2) / tooltip.offsetHeight)
            const width = tooltip.offsetWidth * scale
            const height = tooltip.offsetHeight * scale
            const anchorX = chartBounds.left + x
            const anchorY = chartBounds.top + y
            const right = clientWidth - width - gap
            const bottom = clientHeight - height - gap
            const left = anchorX + gap <= right ? anchorX + gap : anchorX - width - gap
            tooltip.style.transform = scale < 1 ? `scale(${scale})` : ''
            tooltip.style.left = Math.max(gap, Math.min(left, right)) + 'px'
            tooltip.style.top = Math.max(gap, Math.min(anchorY + gap, bottom)) + 'px'
        }

        update()
        const observer = new ResizeObserver(update)
        observer.observe(chart)
        observer.observe(tooltip)
        window.addEventListener('resize', update)
        window.addEventListener('scroll', update, true)
        return () => {
            observer.disconnect()
            window.removeEventListener('resize', update)
            window.removeEventListener('scroll', update, true)
        }
    }, [chartRef, x, y])

    return (
        <div
            ref={tooltipRef}
            className='absolute w-max max-w-[min(22rem,calc(100%-16px))] origin-top-left rounded-lg border border-[#343640] bg-[#16171d]/95 px-3 py-2 text-xs shadow-xl backdrop-blur'
        >
            {children}
        </div>
    )
}

function GrafanaLegendPanel({
    unit,
    title,
    subtitle,
    mode,
    onModeChange,
    series,
    rows,
    formatValue,
    axisSpec,
    dayAxis,
    zoom,
    openSeries,
    tooltipActive,
    activateTooltip,
    controls,
    emptyMessage = 'Waiting for child workload samples…',
}: {
    title: string
    subtitle?: string
    /** Extra controls shown before the layout switch. */
    controls?: ReactNode
    /** Words shown while no child has a value. */
    emptyMessage?: string
    mode: 'stacked' | 'individual'
    onModeChange?: (mode: 'stacked' | 'individual') => void
    series: SeriesDescriptor[]
    rows: ChartRow[]
    unit: string
    formatValue: (value: number | null | undefined) => string
    axisSpec: AxisSpec
    dayAxis: boolean
    zoom: {
        start: number
        end: number
        rangeKey: string
        range: MonitorHistoryRange
        onZoom: ChartTimeZoom
        onZoomOut?: () => void
    }
    openSeries?: (id: string) => void
    tooltipActive: boolean
    activateTooltip: () => void
}) {
    const chartRef = useRef<SVGSVGElement>(null)
    const [tooltipPortal, setTooltipPortal] = useState<HTMLElement>()
    useEffect(() => setTooltipPortal(document.body), [])

    const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set())
    const visibleSeries = useMemo(() => series.filter((s) => !hidden.has(s.id)), [series, hidden])

    const toggleSeries = (id: string) => {
        setHidden((previous) => {
            const next = new Set(previous)
            if (next.has(id)) next.delete(id)
            else next.add(id)
            return next
        })
    }

    const allChecked = visibleSeries.length === series.length && series.length > 0
    const hasData = rows.length > 0 && visibleSeries.length > 0
    const { start, end, onZoom, rangeKey, onZoomOut } = zoom
    const axis = useMemo(() => {
        const totals = rows.map((row) =>
            visibleSeries.reduce((sum, { id }) => {
                const value = row[id]
                return typeof value === 'number' ? (mode === 'stacked' ? sum + value : Math.max(sum, value)) : sum
            }, 0),
        )
        return buildAxis(extentOf(totals), { ...axisSpec, includeZero: true })
    }, [rows, visibleSeries, mode, axisSpec])

    return (
        <section className='chart-card'>
            <div className='flex flex-wrap items-center justify-between gap-2 border-b border-[#23252c] bg-[#18191f] px-4 py-2.5'>
                <div className='min-w-0'>
                    <h3 className='text-[13px] font-medium text-foreground'>{title}</h3>
                    {subtitle && <p className='text-[11px] text-muted-foreground'>{subtitle}</p>}
                </div>
                <div className='ml-auto flex flex-wrap items-center justify-end gap-2'>
                    {controls}
                    {onModeChange && (
                        <div className='chart-switch' role='group' aria-label='Chart layout'>
                            <button
                                type='button'
                                aria-pressed={mode === 'stacked'}
                                onClick={() => onModeChange('stacked')}
                            >
                                Stacked
                            </button>
                            <button
                                type='button'
                                aria-pressed={mode === 'individual'}
                                onClick={() => onModeChange('individual')}
                            >
                                Individual
                            </button>
                        </div>
                    )}
                    <ChartMetricsExport
                        range={zoom.range}
                        disabled={!hasData}
                        readTraces={() =>
                            visibleSeries.map((series) => ({
                                source: series.label,
                                key: series.id,
                                unit,
                                points: rows.map((row) => ({
                                    t: row.t,
                                    value: typeof row[series.id] === 'number' ? (row[series.id] as number) : null,
                                })),
                            }))
                        }
                    />
                </div>
            </div>

            <div className='grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_270px]'>
                <div
                    className='grid h-[240px] min-w-0 grid-rows-[minmax(0,1fr)_auto] gap-1 p-3 pr-2'
                    onContextMenu={
                        hasData
                            ? (event) => {
                                  event.preventDefault()
                                  onZoomOut?.()
                              }
                            : undefined
                    }
                    onPointerEnter={activateTooltip}
                    onKeyDown={activateTooltip}
                >
                    {hasData ? (
                        <ResponsiveContainer width='100%' height='100%'>
                            <AreaChart
                                ref={chartRef}
                                syncId={'workload-' + zoom.rangeKey}
                                syncMethod='value'
                                data={rows}
                                margin={{ top: 8, right: 12, left: 4, bottom: 0 }}
                            >
                                <CartesianGrid stroke='#24262f' strokeDasharray='3 3' vertical={false} />
                                <XAxis
                                    dataKey='t'
                                    type='number'
                                    scale='time'
                                    domain={[start, end]}
                                    allowDataOverflow
                                    tickFormatter={(value: number) => clock(new Date(value).toISOString(), dayAxis)}
                                    tick={{ fill: '#8e9099', fontSize: 10.5, fontFamily: 'var(--mono)' }}
                                    axisLine={{ stroke: '#2a2c34' }}
                                    tickLine={false}
                                    minTickGap={42}
                                />
                                <YAxis
                                    domain={axis.domain}
                                    ticks={axis.ticks}
                                    interval={0}
                                    tickFormatter={axis.format}
                                    tick={{ fill: '#8e9099', fontSize: 10.5, fontFamily: 'var(--mono)' }}
                                    axisLine={false}
                                    tickLine={false}
                                    width={axis.width}
                                />
                                <Tooltip
                                    portal={tooltipPortal}
                                    wrapperStyle={workloadTooltipWrapper}
                                    content={({ active, coordinate, payload, label }) => {
                                        if (!tooltipActive || !active || !coordinate || !payload?.length) return null
                                        const items = [...payload]
                                            .filter((entry) => typeof entry.value === 'number')
                                            .sort((a, b) => Number(b.value ?? 0) - Number(a.value ?? 0))
                                            .slice(0, 10)
                                        if (!items.length) return null
                                        return (
                                            <WorkloadTooltip chartRef={chartRef} x={coordinate.x} y={coordinate.y}>
                                                <div className='mb-1.5 border-b border-[#282a33] pb-1 font-mono text-[10.5px] text-muted-foreground'>
                                                    {typeof label === 'number' &&
                                                        clock(new Date(label).toISOString(), dayAxis)}
                                                </div>
                                                <div className='grid gap-1'>
                                                    {items.map((entry) => (
                                                        <div
                                                            key={String(entry.dataKey)}
                                                            className='flex items-center justify-between gap-4'
                                                        >
                                                            <span className='flex min-w-0 items-center gap-1.5 text-foreground'>
                                                                <span
                                                                    className='inline-block h-1.5 w-3 shrink-0 rounded-full'
                                                                    style={{ backgroundColor: String(entry.color) }}
                                                                />
                                                                <span className='[overflow-wrap:anywhere]'>
                                                                    {String(entry.name)}
                                                                </span>
                                                            </span>
                                                            <span className='shrink-0 font-mono tabular-nums text-foreground'>
                                                                {formatValue(Number(entry.value))}
                                                            </span>
                                                        </div>
                                                    ))}
                                                </div>
                                            </WorkloadTooltip>
                                        )
                                    }}
                                />
                                {visibleSeries.map((s) => (
                                    <Area
                                        key={s.id}
                                        type='monotone'
                                        dataKey={s.id}
                                        name={s.label}
                                        stackId={mode === 'stacked' ? 'stack' : undefined}
                                        stroke={s.color}
                                        strokeWidth={1.5}
                                        fill={s.color}
                                        fillOpacity={mode === 'stacked' ? 0.42 : 0.16}
                                        isAnimationActive={false}
                                        connectNulls={false}
                                        activeDot={openSeries ? { onClick: () => openSeries(s.id) } : undefined}
                                    />
                                ))}
                                <ChartZoom key={rangeKey} start={start} end={end} onZoom={onZoom} />
                            </AreaChart>
                        </ResponsiveContainer>
                    ) : (
                        <div className='flex h-full items-center justify-center text-xs text-muted-foreground'>
                            {series.length === 0
                                ? 'No series configured for this panel.'
                                : visibleSeries.length === 0
                                  ? 'Select at least one series on the right to display.'
                                  : emptyMessage}
                        </div>
                    )}
                    {hasData && (
                        <p className='px-2 text-[11px] text-muted-foreground'>
                            Click twice or drag to zoom in · Right-click to zoom out
                        </p>
                    )}
                </div>

                <div className='flex max-h-[240px] flex-col border-t border-[#23252c] bg-[#121317] lg:border-t-0 lg:border-l'>
                    <div className='flex items-center justify-between border-b border-[#23252c] px-3 py-1.5 font-mono text-[10.5px] text-muted-foreground'>
                        <button
                            type='button'
                            className='inline-flex items-center gap-1.5 hover:text-foreground'
                            onClick={() => setHidden(allChecked ? new Set(series.map((s) => s.id)) : new Set())}
                        >
                            <span
                                className={`inline-flex size-3.5 items-center justify-center rounded border ${
                                    allChecked
                                        ? 'border-primary bg-primary text-primary-foreground'
                                        : 'border-[#444652] bg-transparent'
                                }`}
                                aria-hidden='true'
                            >
                                {allChecked && <LuCheck className='size-2.5' />}
                            </span>
                            <span>Name</span>
                        </button>
                        <span>Last</span>
                    </div>
                    <div className='flex-1 overflow-y-auto px-1.5 py-1'>
                        {series.map((s) => {
                            const checked = !hidden.has(s.id)
                            const rowClass = 'flex min-w-0 flex-1 items-center gap-1.5'
                            const content = (
                                <>
                                    <span
                                        className='h-1 w-2.5 shrink-0 rounded-full'
                                        style={{ backgroundColor: s.color, opacity: checked ? 1 : 0.35 }}
                                        aria-hidden='true'
                                    />
                                    <span className='min-w-0 truncate'>{s.label}</span>
                                    <span className='ml-auto shrink-0 pl-1 font-mono text-[11px] tabular-nums'>
                                        {s.stopped ? STOPPED_LABEL : formatValue(s.last)}
                                    </span>
                                </>
                            )
                            return (
                                <div
                                    key={s.id}
                                    className={`flex items-center gap-1.5 rounded px-1.5 text-[11.5px] hover:bg-[#1c1e26] ${
                                        checked ? 'text-foreground' : 'text-muted-foreground'
                                    }`}
                                >
                                    <input
                                        type='checkbox'
                                        checked={checked}
                                        aria-label={'Show ' + s.label}
                                        onChange={() => toggleSeries(s.id)}
                                        className='size-3.5 shrink-0 cursor-pointer rounded accent-primary focus-visible:ring-2 focus-visible:ring-[#6e7075]'
                                    />
                                    {openSeries ? (
                                        <button
                                            type='button'
                                            className={
                                                rowClass +
                                                ' rounded-sm py-1 text-left hover:text-primary focus-visible:ring-2 focus-visible:ring-[#6e7075]'
                                            }
                                            title={s.label}
                                            aria-label={'Open ' + s.label}
                                            onClick={() => openSeries(s.id)}
                                        >
                                            {content}
                                        </button>
                                    ) : (
                                        <span className={rowClass + ' py-1'} title={s.label}>
                                            {content}
                                        </span>
                                    )}
                                </div>
                            )
                        })}
                    </div>
                </div>
            </div>
        </section>
    )
}

export default function WorkloadCharts({
    active = true,
    openWorkload,
    nodeId,
    enclosingId,
    enclosingName,
    local,
    directChildren,
    leafChildren,
    refreshIntervalMs,
    liveSample,
    range,
    onRangeChange,
    onZoom,
    onZoomOut,
}: {
    active?: boolean
    nodeId: string
    enclosingId: string
    enclosingName: string
    local: boolean
    openWorkload: (item: WorkloadTarget) => void
    directChildren: WorkloadChildEntry[]
    leafChildren: WorkloadChildEntry[]
    refreshIntervalMs?: number
    liveSample?: Sample | null
    range: MonitorHistoryRange
    onRangeChange: (range: MonitorHistoryRange) => void
    onZoom: ChartTimeZoom
    onZoomOut?: () => void
}) {
    const canToggleLeaves =
        leafChildren.length > 0 &&
        (leafChildren.length !== directChildren.length ||
            leafChildren.some((leaf, idx) => leaf.id !== directChildren[idx]?.id))

    const [scopeMode, setScopeMode] = useState<'direct' | 'leaves'>('direct')
    const children = scopeMode === 'leaves' && canToggleLeaves ? leafChildren : directChildren
    const [page, setPage] = useState(0)
    const activePage = Math.min(page, Math.max(0, Math.ceil(children.length / 40) - 1))
    const activeChildren = useMemo(() => children.slice(activePage * 40, (activePage + 1) * 40), [children, activePage])
    const openSeries = (id: string) => {
        const entry = activeChildren.find((c) => c.id === id)
        if (entry) openWorkload(entry.item)
    }

    const [cpuMode, setCpuMode] = useState<'stacked' | 'individual'>('stacked')
    const [memStackMode, setMemStackMode] = useState<'stacked' | 'individual'>('stacked')
    const [networkMode, setNetworkMode] = useState<'stacked' | 'individual'>('stacked')
    const [networkDirection, setNetworkDirection] = useState<NetworkDirection>('total')
    const [tooltipChart, setTooltipChart] = useState<
        'cpu' | 'memory-stack' | 'memory-individual' | 'network' | 'custom'
    >()
    const [barMetric, setBarMetric] = useState<'cpu' | 'memory'>('cpu')
    const [barZoom, setBarZoom] = useState<[number, number]>()

    const storageKey = workloadGroupsStorageKey(nodeId, enclosingId)
    const [customGroups, setCustomGroups] = useState<CustomWorkloadGroup[]>(() => readCustomWorkloadGroups(storageKey))
    const [includeOthers, setIncludeOthers] = useState(true)
    const [customMetric, setCustomMetric] = useState<'memory' | 'cpu'>('memory')
    const [customChartMode, setCustomChartMode] = useState<'stacked' | 'individual'>('stacked')

    // Group editor form state
    const [editingGroupId, setEditingGroupId] = useState<string | 'new' | null>(null)
    const [draftName, setDraftName] = useState('')
    const [draftColor, setDraftColor] = useState<string>(WORKLOAD_SERIES_PALETTE[0])
    const [draftMembers, setDraftMembers] = useState<string[]>([])

    const [historyMap, setHistoryMap] = useState<Record<string, MonitorSeries['series'][string]>>({})
    const [resolutionMs, setResolutionMs] = useState(10000)
    const [livePoints, setLivePoints] = useState<LiveSamplePoint[]>([])

    const effectiveMs = refreshIntervalMs ?? (local ? MONITOR_REFRESH_LOCAL_DEFAULT_MS : MONITOR_REFRESH_DEFAULT_MS)
    const moving = isLiveRange(range)
    const rangeKey = typeof range === 'string' ? range : `${range.from}/${range.to}`

    const childIdsKey = useMemo(() => activeChildren.map((c) => c.id).join(','), [activeChildren])

    const requestedKeys = useMemo(
        () =>
            new Set(
                childIdsKey
                    .split(',')
                    .flatMap((id) => [id + '.cpu.used', id + '.memory.used', ...childNetworkKeys(id)]),
            ),
        [childIdsKey],
    )
    useEffect(() => {
        if (!active || !moving || !liveSample?.at) return
        const sample = { at: liveSample.at, metrics: liveSample.metrics.filter((m) => requestedKeys.has(m.key)) }
        setLivePoints((previous) => appendLiveSamplePoint(previous, sample, 600))
    }, [active, liveSample, moving, requestedKeys])

    const previousHistoryScope = useRef('')
    useEffect(() => {
        const ids = childIdsKey ? childIdsKey.split(',').slice(0, 40) : []
        if (!active || !ids.length) return
        const scope = JSON.stringify([nodeId, local, rangeKey, childIdsKey])
        if (previousHistoryScope.current !== scope) {
            previousHistoryScope.current = scope
            setHistoryMap({})
        }
        const allKeys = ids.flatMap((id) => [`${id}.cpu.used`, `${id}.memory.used`, ...childNetworkKeys(id)])
        const controller = new AbortController()
        let timeout: ReturnType<typeof setTimeout>
        const chunks = historyKeyBatches(allKeys)
        async function fetchAll() {
            try {
                const { start, end } = timeRangeBounds(range)
                if (end <= start) return
                const readChunk = (chunk: string[]) => {
                    if (local) {
                        return desktopPlatform()!.localSeries(start, end, chunk, false)
                    }
                    const query = new URLSearchParams({
                        from: new Date(start).toISOString(),
                        to: new Date(end).toISOString(),
                        keys: chunk.join(','),
                    })
                    return monitor<MonitorSeries>(
                        '/nodes/' + nodeId + '/history/batch?' + query,
                        'GET',
                        undefined,
                        controller.signal,
                    )
                }
                const results = []
                for (const chunk of chunks) {
                    if (controller.signal.aborted) return
                    results.push(await readChunk(chunk))
                }

                if (controller.signal.aborted) return
                const merged: Record<string, MonitorSeries['series'][string]> = {}
                for (const res of results) {
                    if (res?.series) Object.assign(merged, res.series)
                }
                setResolutionMs(Math.max(1, ...results.map((r) => r.resolutionSeconds)) * 1000)
                setHistoryMap(merged)
            } catch {
                // Keep previous history on transient errors.
            } finally {
                if (!controller.signal.aborted && moving) {
                    timeout = setTimeout(fetchAll, Math.max(2000, effectiveMs * 2))
                }
            }
        }

        void fetchAll()
        return () => {
            controller.abort()
            clearTimeout(timeout)
        }
    }, [active, childIdsKey, effectiveMs, local, moving, nodeId, range, rangeKey])

    const historyTimestamps = useMemo(() => {
        const timestamps = new Map<string, number>()
        for (const series of Object.values(historyMap)) {
            for (const point of series) {
                if (!timestamps.has(point.at)) timestamps.set(point.at, Date.parse(point.at))
            }
        }
        return timestamps
    }, [historyMap])

    const { bounds, cpuSeries, cpuRows, memSeries, memRows, networkSeries, networkRows } = useMemo(() => {
        const bounds = timeRangeBounds(range)
        const rowChildren = activeChildren.map((child) => ({ id: child.id, stopped: isStopped(child.item) }))
        const buildForResource = (
            keysOf: (childId: string) => readonly string[],
            combine: Parameters<typeof collectChildRows>[0]['combine'],
        ) => {
            const byTime = collectChildRows({
                children: rowChildren,
                keysOf,
                combine,
                history: historyMap,
                timestamps: historyTimestamps,
                live: livePoints,
                bounds,
                moving,
            })
            const lastByChild = new Map<string, number>()
            const sortedRows = [...byTime.values()].sort((a, b) => a.t - b.t)
            // Derive legends and rankings from the same time-filtered rows as the plotted traces.
            for (const row of sortedRows) {
                for (const child of activeChildren) {
                    const value = row[child.id]
                    if (typeof value === 'number') lastByChild.set(child.id, value)
                }
            }
            const series: SeriesDescriptor[] = rankSeries(
                activeChildren.map((child, idx) => {
                    const stopped = isStopped(child.item)
                    return {
                        id: child.id,
                        label: child.label,
                        color: seriesColor(idx),
                        last: stopped ? null : (lastByChild.get(child.id) ?? null),
                        ...(stopped ? { stopped } : {}),
                    }
                }),
            )

            const rows: ChartRow[] = []
            for (const row of sortedRows) {
                const previous = rows.at(-1)
                if (previous && row.t - previous.t > Math.max(resolutionMs, effectiveMs) * 1.5) {
                    const t = (previous.t + row.t) / 2
                    rows.push({ t, at: new Date(t).toISOString() })
                }
                rows.push(row)
            }
            return { series, rows }
        }

        const cpu = buildForResource((id) => [`${id}.cpu.used`], firstValue)
        const mem = buildForResource((id) => [`${id}.memory.used`], firstValue)
        const network = buildForResource(childNetworkKeys, ([rx, tx]) => combineNetwork(networkDirection, rx, tx))
        return {
            bounds,
            cpuSeries: cpu.series,
            cpuRows: cpu.rows,
            memSeries: mem.series,
            memRows: mem.rows,
            networkSeries: network.series,
            networkRows: network.rows,
        }
    }, [
        activeChildren,
        historyMap,
        historyTimestamps,
        livePoints,
        moving,
        networkDirection,
        range,
        resolutionMs,
        effectiveMs,
    ])
    const showNetwork = activeChildren.some(({ item }) => item.kind === 'docker')

    const zoom = {
        ...bounds,
        rangeKey,
        range,
        onZoom,
        onZoomOut:
            onZoomOut ??
            (() => {
                const widerRange = zoomOutTimeRange(range)
                if (widerRange) onRangeChange(widerRange)
            }),
    }
    const dayAxis = bounds.end - bounds.start >= 86_400_000

    const barData = useMemo(
        () => topConsumerRows(barMetric === 'cpu' ? cpuSeries : memSeries, barMetric),
        [barMetric, cpuSeries, memSeries],
    )
    const barAxis = useMemo(
        () =>
            buildAxis(extentOf([0, ...barData.map(({ value }) => value)]), {
                unit: barMetric === 'cpu' ? '%' : 'B',
                ...(barZoom ? { range: barZoom, exact: true } : {}),
            }),
        [barData, barMetric, barZoom],
    )
    const barDomain = barAxis.domain

    const customChartData = useMemo(() => {
        const rows = customMetric === 'memory' ? memRows : cpuRows
        return buildGroupedSeries(rows, activeChildren, customGroups, includeOthers, children.length > 40)
    }, [activeChildren, cpuRows, customGroups, customMetric, includeOthers, memRows, children.length])

    function startNewGroup() {
        setEditingGroupId('new')
        setDraftName('')
        setDraftColor(WORKLOAD_SERIES_PALETTE[customGroups.length % WORKLOAD_SERIES_PALETTE.length]!)
        setDraftMembers([])
    }

    function startEditGroup(group: CustomWorkloadGroup) {
        setEditingGroupId(group.id)
        setDraftName(group.name)
        setDraftColor(group.color)
        setDraftMembers(group.memberIds)
    }

    function saveDraftGroup() {
        const trimmed = draftName.trim()
        if (!trimmed || draftMembers.length === 0) return
        let next: CustomWorkloadGroup[]
        if (editingGroupId === 'new') {
            next = [
                ...customGroups,
                {
                    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
                    name: trimmed.slice(0, 64),
                    color: draftColor,
                    memberIds: [...new Set(draftMembers)],
                },
            ]
        } else {
            next = customGroups.map((g) =>
                g.id === editingGroupId
                    ? { ...g, name: trimmed.slice(0, 64), color: draftColor, memberIds: [...new Set(draftMembers)] }
                    : g,
            )
        }
        setCustomGroups(next)
        saveCustomWorkloadGroups(storageKey, next)
        setEditingGroupId(null)
    }

    function deleteGroup(id: string) {
        const next = customGroups.filter((g) => g.id !== id)
        setCustomGroups(next)
        saveCustomWorkloadGroups(storageKey, next)
        if (editingGroupId === id) setEditingGroupId(null)
    }

    function toggleDraftMember(id: string) {
        setDraftMembers((previous) =>
            previous.includes(id) ? previous.filter((item) => item !== id) : [...previous, id],
        )
    }

    if (activeChildren.length === 0) return null

    return (
        <div className='mt-6 grid gap-4' aria-label={`${enclosingName} child telemetry`}>
            <div className='flex flex-wrap items-center justify-between gap-2'>
                <div className='flex items-center gap-2'>
                    <LuLayers className='size-4 text-primary' aria-hidden='true' />
                    <h2 className='text-sm font-semibold text-foreground'>
                        Children telemetry ({activeChildren.length})
                    </h2>
                </div>
                <TimeRangePicker value={range} onChange={onRangeChange} onZoomOut={onZoomOut} />
                {canToggleLeaves && (
                    <div className='chart-switch chart-switch-scope' role='group' aria-label='Workload scope'>
                        <button
                            type='button'
                            aria-pressed={scopeMode === 'direct'}
                            onClick={() => {
                                setScopeMode('direct')
                                setBarZoom(undefined)
                            }}
                        >
                            Direct children ({directChildren.length})
                        </button>
                        <button
                            type='button'
                            aria-pressed={scopeMode === 'leaves'}
                            onClick={() => {
                                setScopeMode('leaves')
                                setBarZoom(undefined)
                            }}
                        >
                            All containers ({leafChildren.length})
                        </button>
                    </div>
                )}
            </div>

            {children.length > 40 && (
                <div className='flex items-center gap-2'>
                    <button className='outline-btn' disabled={!activePage} onClick={() => setPage(activePage - 1)}>
                        Previous
                    </button>
                    Workloads {activePage * 40 + 1}–{Math.min((activePage + 1) * 40, children.length)} of{' '}
                    {children.length}
                    <button
                        className='outline-btn'
                        disabled={(activePage + 1) * 40 >= children.length}
                        onClick={() => setPage(activePage + 1)}
                    >
                        Next
                    </button>
                </div>
            )}
            {/* 1. CPU Usage per Child (Stacked Area / Individual) */}
            <GrafanaLegendPanel
                tooltipActive={active && tooltipChart === 'cpu'}
                activateTooltip={() => setTooltipChart('cpu')}
                title={`CPU Usage per ${scopeMode === 'leaves' ? 'Container' : 'Child'}`}
                subtitle='Multi-core CPU utilization (100% = 1 full core)'
                mode={cpuMode}
                onModeChange={setCpuMode}
                openSeries={openSeries}
                series={cpuSeries}
                rows={cpuRows}
                unit='cores'
                formatValue={formatCpuPercent}
                axisSpec={CPU_AXIS}
                dayAxis={dayAxis}
                zoom={zoom}
            />

            {/* 2. Memory — Total + Stacked Breakdown */}
            <GrafanaLegendPanel
                tooltipActive={active && tooltipChart === 'memory-stack'}
                activateTooltip={() => setTooltipChart('memory-stack')}
                title='Memory — Total + Breakdown'
                subtitle='Combined memory footprint across active children'
                mode={memStackMode}
                onModeChange={setMemStackMode}
                openSeries={openSeries}
                series={memSeries}
                rows={memRows}
                unit='B'
                formatValue={formatMemoryValue}
                axisSpec={BYTES_AXIS}
                dayAxis={dayAxis}
                zoom={zoom}
            />

            {/* 3. Memory — Individual Usage (Overlapping non-stacked areas) */}
            <GrafanaLegendPanel
                tooltipActive={active && tooltipChart === 'memory-individual'}
                activateTooltip={() => setTooltipChart('memory-individual')}
                title='Memory — Individual Usage'
                subtitle='Compare individual child memory curves on a shared scale'
                mode='individual'
                openSeries={openSeries}
                series={memSeries}
                rows={memRows}
                unit='B'
                formatValue={formatMemoryValue}
                axisSpec={BYTES_AXIS}
                dayAxis={dayAxis}
                zoom={zoom}
            />

            {/* 4. Network per child (receive, send or both) */}
            {showNetwork && (
                <GrafanaLegendPanel
                    tooltipActive={active && tooltipChart === 'network'}
                    activateTooltip={() => setTooltipChart('network')}
                    title={`Network per ${scopeMode === 'leaves' ? 'Container' : 'Child'}`}
                    subtitle='Bytes per second over every interface of the child'
                    controls={
                        <div className='chart-switch' role='group' aria-label='Network direction'>
                            {NETWORK_DIRECTIONS.map(({ key, label }) => (
                                <button
                                    key={key}
                                    type='button'
                                    aria-pressed={networkDirection === key}
                                    onClick={() => setNetworkDirection(key)}
                                >
                                    {label}
                                </button>
                            ))}
                        </div>
                    }
                    emptyMessage={NETWORK_EMPTY}
                    mode={networkMode}
                    onModeChange={setNetworkMode}
                    openSeries={openSeries}
                    series={networkSeries}
                    rows={networkRows}
                    unit='B/s'
                    formatValue={formatNetworkRate}
                    axisSpec={NETWORK_AXIS}
                    dayAxis={dayAxis}
                    zoom={zoom}
                />
            )}

            {/* 4. Horizontal Bar Chart — Top Consumers */}
            <section className='chart-card'>
                <div className='flex flex-wrap items-center justify-between gap-2 border-b border-[#23252c] bg-[#18191f] px-4 py-2.5'>
                    <div>
                        <h3 className='text-[13px] font-medium text-foreground'>Top Resource Consumers</h3>
                        <p className='text-[11px] text-muted-foreground'>
                            Live horizontal distribution across the highest-usage children
                        </p>
                    </div>
                    <div className='chart-switch' role='group' aria-label='Measurement'>
                        <button
                            type='button'
                            aria-pressed={barMetric === 'cpu'}
                            onClick={() => {
                                setBarMetric('cpu')
                                setBarZoom(undefined)
                            }}
                        >
                            CPU %
                        </button>
                        <button
                            type='button'
                            aria-pressed={barMetric === 'memory'}
                            onClick={() => {
                                setBarMetric('memory')
                                setBarZoom(undefined)
                            }}
                        >
                            Memory
                        </button>
                    </div>
                </div>
                <div
                    className='grid w-full min-w-0 grid-rows-[minmax(0,1fr)_auto] gap-1 p-3'
                    style={{ height: barData.length ? topConsumerHeight(barData.length) + BAR_HINT_PX : EMPTY_BAR_PX }}
                    onContextMenu={
                        barData.length
                            ? (event) => {
                                  event.preventDefault()
                                  setBarZoom(undefined)
                              }
                            : undefined
                    }
                >
                    {barData.length > 0 ? (
                        <ResponsiveContainer width='100%' height='100%'>
                            <BarChart
                                data={barData}
                                layout='vertical'
                                margin={{ top: 4, right: 24, left: 8, bottom: 4 }}
                            >
                                <CartesianGrid stroke='#24262f' strokeDasharray='3 3' horizontal={false} />
                                <XAxis
                                    type='number'
                                    domain={barDomain}
                                    ticks={barAxis.ticks}
                                    interval={0}
                                    allowDataOverflow
                                    tickFormatter={barAxis.format}
                                    tick={{ fill: '#8e9099', fontSize: 10.5, fontFamily: 'var(--mono)' }}
                                    axisLine={{ stroke: '#2a2c34' }}
                                    tickLine={false}
                                />
                                <YAxis
                                    type='category'
                                    dataKey='name'
                                    interval={0}
                                    width={150}
                                    tick={{ fill: '#d6d7dc', fontSize: 11, fontFamily: 'var(--mono)' }}
                                    axisLine={false}
                                    tickLine={false}
                                    tickFormatter={(v) => {
                                        const text = String(v)
                                        return text.length > 20 ? text.slice(0, 19) + '…' : text
                                    }}
                                />
                                <Tooltip
                                    cursor={{ fill: 'rgba(255,255,255,0.03)' }}
                                    labelStyle={{ color: 'var(--foreground)' }}
                                    itemStyle={{ color: colors[barMetric] }}
                                    formatter={(value) =>
                                        barMetric === 'cpu'
                                            ? [formatCpuPercent(Number(value) / 100), 'CPU']
                                            : [fmt(Number(value), 'B'), 'Memory']
                                    }
                                    contentStyle={{
                                        background: '#16171d',
                                        border: '1px solid #343640',
                                        borderRadius: 8,
                                        fontSize: 12,
                                    }}
                                />
                                <Bar dataKey='value' radius={[0, 4, 4, 0]} maxBarSize={18} isAnimationActive={false}>
                                    {barData.map((entry) => (
                                        <Cell key={entry.name} fill={entry.color} fillOpacity={0.85} />
                                    ))}
                                </Bar>
                                <ChartZoom
                                    key={barMetric + '/' + scopeMode + '/' + (barZoom?.join('/') ?? 'full')}
                                    start={barDomain[0]}
                                    end={barDomain[1]}
                                    onValueZoom={setBarZoom}
                                />
                            </BarChart>
                        </ResponsiveContainer>
                    ) : (
                        <div className='flex h-full items-center justify-center text-xs text-muted-foreground'>
                            No active resource data yet.
                        </div>
                    )}
                    {barData.length > 0 && (
                        <div className='flex items-center gap-3 px-2 text-[11px] text-muted-foreground'>
                            <span>Click twice or drag to zoom in · Right-click to reset</span>
                            {barZoom && (
                                <button
                                    type='button'
                                    className='text-primary hover:underline'
                                    onClick={() => setBarZoom(undefined)}
                                >
                                    Reset zoom
                                </button>
                            )}
                        </div>
                    )}
                </div>
            </section>

            {/* 5. Custom Groups per Enclosing Node */}
            <section className='chart-card'>
                <div className='flex flex-wrap items-center justify-between gap-2 border-b border-[#23252c] bg-[#18191f] px-4 py-2.5'>
                    <div className='flex items-center gap-2'>
                        <LuFolderPlus className='size-4 text-primary' aria-hidden='true' />
                        <div>
                            <h3 className='text-[13px] font-medium text-foreground'>Custom Groups — {enclosingName}</h3>
                            <p className='text-[11px] text-muted-foreground'>
                                Group specific children together and toggle them on the chart
                            </p>
                        </div>
                    </div>
                    <div className='flex flex-wrap items-center gap-2'>
                        <label className='inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground hover:text-foreground'>
                            <input
                                type='checkbox'
                                checked={includeOthers}
                                onChange={(e) => setIncludeOthers(e.target.checked)}
                                className='accent-primary'
                            />
                            <span>Include Others</span>
                        </label>
                        <div className='chart-switch' role='group' aria-label='Measurement'>
                            <button
                                type='button'
                                aria-pressed={customMetric === 'cpu'}
                                onClick={() => setCustomMetric('cpu')}
                            >
                                CPU
                            </button>
                            <button
                                type='button'
                                aria-pressed={customMetric === 'memory'}
                                onClick={() => setCustomMetric('memory')}
                            >
                                Memory
                            </button>
                        </div>
                        <button
                            type='button'
                            onClick={startNewGroup}
                            className='outline-btn chart-action chart-action-accent'
                        >
                            <LuPlus className='size-3.5' aria-hidden='true' />
                            New group
                        </button>
                    </div>
                </div>

                {customGroups.length > 0 && (
                    <div className='flex flex-wrap items-center gap-2 border-b border-[#23252c] bg-[#121317] px-4 py-2'>
                        {customGroups.map((group) => (
                            <div
                                key={group.id}
                                className='inline-flex items-center gap-2 rounded-md border border-[#2f313a] bg-[#18191f] px-2.5 py-1 text-xs'
                            >
                                <span
                                    className='inline-block size-2.5 rounded-full'
                                    style={{ backgroundColor: group.color }}
                                />
                                <span className='font-medium text-foreground'>{group.name}</span>
                                <span className='font-mono text-[10.5px] text-muted-foreground'>
                                    ({group.memberIds.length})
                                </span>
                                <button
                                    type='button'
                                    aria-label={`Edit ${group.name}`}
                                    onClick={() => startEditGroup(group)}
                                    className='text-muted-foreground hover:text-foreground'
                                >
                                    <LuPencil className='size-3' />
                                </button>
                                <button
                                    type='button'
                                    aria-label={`Delete ${group.name}`}
                                    onClick={() => deleteGroup(group.id)}
                                    className='text-muted-foreground hover:text-destructive'
                                >
                                    <LuTrash2 className='size-3' />
                                </button>
                            </div>
                        ))}
                    </div>
                )}

                {editingGroupId !== null && (
                    <div className='border-b border-[#282a33] bg-[#17181f] p-4'>
                        <div className='flex flex-wrap items-center justify-between gap-2'>
                            <h4 className='text-xs font-semibold text-foreground'>
                                {editingGroupId === 'new' ? 'Create custom group' : 'Edit custom group'}
                            </h4>
                            <button
                                type='button'
                                aria-label='Cancel group editing'
                                onClick={() => setEditingGroupId(null)}
                                className='text-muted-foreground hover:text-foreground'
                            >
                                <LuX className='size-4' />
                            </button>
                        </div>
                        <div className='mt-3 flex flex-wrap items-center gap-3'>
                            <input
                                type='text'
                                value={draftName}
                                onChange={(e) => setDraftName(e.target.value)}
                                placeholder='Group name (e.g. Databases, Shared services)'
                                maxLength={64}
                                className='h-8 min-w-[240px] flex-1 rounded-md border border-[#343640] bg-[#111216] px-2.5 text-xs text-foreground placeholder:text-muted-foreground'
                            />
                            <div className='flex flex-wrap items-center gap-1.5'>
                                {WORKLOAD_SERIES_PALETTE.slice(0, 8).map((swatch) => (
                                    <button
                                        key={swatch}
                                        type='button'
                                        aria-label={`Select color ${swatch}`}
                                        onClick={() => setDraftColor(swatch)}
                                        className={`size-5 rounded-full border-2 transition-transform ${
                                            draftColor === swatch
                                                ? 'scale-110 border-white'
                                                : 'border-transparent opacity-75 hover:opacity-100'
                                        }`}
                                        style={{ backgroundColor: swatch }}
                                    />
                                ))}
                            </div>
                        </div>
                        <div className='mt-3'>
                            <p className='mb-1.5 text-[11px] text-muted-foreground'>
                                Check children to include ({draftMembers.length} selected):
                            </p>
                            <div className='grid max-h-[150px] grid-cols-1 gap-1 overflow-y-auto rounded-md border border-[#282a33] bg-[#111216] p-2 sm:grid-cols-2 lg:grid-cols-3'>
                                {activeChildren.map((child) => {
                                    const selected = draftMembers.includes(child.id)
                                    return (
                                        <label
                                            key={child.id}
                                            className={`flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-xs transition-colors ${
                                                selected
                                                    ? 'bg-primary/12 text-foreground'
                                                    : 'text-muted-foreground hover:bg-[#1a1c24] hover:text-foreground'
                                            }`}
                                        >
                                            <input
                                                type='checkbox'
                                                checked={selected}
                                                onChange={() => toggleDraftMember(child.id)}
                                                className='accent-primary'
                                            />
                                            <span className='truncate' title={child.label}>
                                                {child.label}
                                            </span>
                                        </label>
                                    )
                                })}
                            </div>
                        </div>
                        <div className='mt-3 flex justify-end gap-2'>
                            <button
                                type='button'
                                onClick={() => setEditingGroupId(null)}
                                className='rounded-md border border-[#343640] px-3 py-1 text-xs text-muted-foreground hover:text-foreground'
                            >
                                Cancel
                            </button>
                            <button
                                type='button'
                                disabled={!draftName.trim() || draftMembers.length === 0}
                                onClick={saveDraftGroup}
                                className='rounded-md bg-primary px-3 py-1 text-xs font-semibold text-primary-foreground disabled:opacity-40'
                            >
                                Save group
                            </button>
                        </div>
                    </div>
                )}

                {customGroups.length > 0 ? (
                    <div className='p-3'>
                        <GrafanaLegendPanel
                            tooltipActive={active && tooltipChart === 'custom'}
                            activateTooltip={() => setTooltipChart('custom')}
                            title={`${enclosingName} — Custom Groups (${customMetric === 'memory' ? 'Memory' : 'CPU'})`}
                            subtitle={
                                children.length > 40
                                    ? 'Page subtotal for each group. Saved membership spans every page.'
                                    : undefined
                            }
                            mode={customChartMode}
                            onModeChange={setCustomChartMode}
                            series={customChartData.series}
                            rows={customChartData.rows}
                            unit={customMetric === 'memory' ? 'B' : 'cores'}
                            formatValue={customMetric === 'memory' ? formatMemoryValue : formatCpuPercent}
                            axisSpec={customMetric === 'memory' ? BYTES_AXIS : CPU_AXIS}
                            dayAxis={dayAxis}
                            zoom={zoom}
                        />
                    </div>
                ) : (
                    editingGroupId === null && (
                        <div className='px-4 py-6 text-center text-xs text-muted-foreground'>
                            No custom groups yet for <strong className='text-foreground'>{enclosingName}</strong>. Click{' '}
                            <strong className='text-primary'>New group</strong> to combine child workloads into custom
                            comparison graphs.
                        </div>
                    )
                )}
            </section>
        </div>
    )
}
