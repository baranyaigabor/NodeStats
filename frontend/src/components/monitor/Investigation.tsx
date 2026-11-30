'use client'
import { useSearchParams } from 'next/navigation'
import { readChannelMap, writeChannelMap } from './saved-view'
import { downloadCsv, markGaps } from './export-data'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import type { MonitorHistoryRange, MonitorSeries } from '@fullstack-starter/shared'
import { desktopPlatform, localNodeId } from '@/lib/native/desktop'
import { colors, fmt, monitor, type NodeInfo, type Reading, type Sample } from './data'
import {
    chartBuckets,
    automaticPeerChannel,
    comparableSensor,
    workloadHistorySensors,
    sensorChannel,
    sensorFamilies,
    type Family,
} from './investigation-data'
import { localTimestamp, timeRangeBounds } from './timeRange'
import { isWorkloadSummary, type WorkloadTarget } from './workload-hierarchy'
import type { ChartTimeZoom } from './ChartZoom'

type WindowData = { id: string; label: string; start: number; end: number; batch: MonitorSeries; cadence: number }
async function loadHistory(id: string, keys: string[], start: number, end: number, signal: AbortSignal) {
    if (id === localNodeId) return desktopPlatform()!.localSeries(start, end, keys, false)
    const query = new URLSearchParams({
        from: new Date(start).toISOString(),
        to: new Date(end).toISOString(),
        keys: keys.join(','),
    })
    return monitor<MonitorSeries>(
        '/nodes/' + encodeURIComponent(id) + '/history/batch?' + query,
        'GET',
        undefined,
        signal,
    )
}
const Trace = memo(function Trace({
    data,
    sensor,
    cursor,
    setCursor,
    onZoom,
    domainStart,
    scale,
    onPoint,
}: {
    data: WindowData
    sensor: Reading
    cursor: number | null
    setCursor: (v: number | null) => void
    onZoom: ChartTimeZoom
    domainStart: number
    scale: { min: number; max: number }
    onPoint?: () => void
}) {
    const { start, end, batch } = data
    const resolution = Math.max(1, batch.resolutionSeconds * 1000, data.cadence)
    const points = batch.series[sensor.key]
    const anchor = useRef<number | null>(null)
    const heat = sensorChannel(sensor) === 'Logical core heatmap'
    const { min: lo, max: hi } = scale
    const { gaps, peak, path, heatBands } = useMemo(() => {
        const { bins, gaps } = chartBuckets(points ?? [], start, end, resolution)
        const values = [...bins.values()]
        const path = [...bins]
            .map(
                ([x, v]) =>
                    (v.breakBefore ? 'M' : 'L') +
                    x +
                    ' ' +
                    (34 - (32 * (v.value - lo)) / (hi - lo)).toFixed(2) +
                    'h0.3',
            )
            .join(' ')
        const peak = values.length ? Math.max(...values.map((v) => v.peak)) : null
        const heatBands = Array.from({ length: 11 }, () => '')
        if (heat)
            for (const [x, v] of bins) {
                const level = Math.round(Math.min(100, Math.max(0, v.value)) / 10)
                const width = Math.max(1, Math.min(320 - x, (batch.resolutionSeconds * 320000) / (end - start)))
                heatBands[level] += 'M' + x + ' 0h' + width.toFixed(2) + 'v36H' + x + 'Z'
            }
        return { gaps, path, peak, heatBands }
    }, [points, start, end, resolution, heat, lo, hi, batch.resolutionSeconds])
    const first = points?.[0],
        last = points?.at(-1)
    const target = cursor == null ? null : start + cursor * (end - start)
    function valueAt(t: number) {
        let low = 0,
            high = points?.length ?? 0
        while (low < high) {
            const middle = (low + high) >>> 1
            if (Date.parse(points![middle]!.at) <= t) low = middle + 1
            else high = middle
        }
        const sample = points?.[low - 1]
        return sample && t - Date.parse(sample.at) < resolution ? sample.value : undefined
    }
    const match = target === null ? undefined : valueAt(target)
    const xAt = (el: SVGSVGElement, x: number) => {
        const rect = el.getBoundingClientRect()
        return Math.max(0, Math.min(1, (x - rect.left) / rect.width))
    }
    return (
        <article className='border-t border-border py-2 text-xs'>
            <div className='flex flex-wrap justify-between gap-1'>
                <strong>
                    {sensor.label} · {data.label}
                </strong>
                <span>
                    {target === null ? 'Last' : new Date(target).toLocaleString()}{' '}
                    {fmt(target === null ? last?.value : match, sensor.unit)}
                </span>
            </div>
            <div className='text-muted-foreground'>
                {sensor.scope} {sensor.key} · Peak {fmt(peak, sensor.unit)} · Change{' '}
                {fmt(first && last ? last.value - first.value : null, sensor.unit)} · {batch.resolutionSeconds}s buckets
                · {gaps} internal gaps · Scale {fmt(lo, sensor.unit)} to {fmt(hi, sensor.unit)}
                {last ? ' · Last bucket ' + new Date(last.at).toLocaleString() : ' · No recorded samples'}
                {last && end - Date.parse(last.at) > resolution * 1.5 ? ' · Stale at window end' : ''}
            </div>
            <button
                className='outline-btn'
                disabled={!points?.length}
                onClick={() =>
                    downloadCsv([
                        {
                            source: data.label,
                            key: sensor.key,
                            unit: sensor.unit,
                            points: markGaps(
                                (points ?? []).map((p) => ({ t: Date.parse(p.at), value: p.value })),
                                resolution,
                            ),
                        },
                    ])
                }
            >
                Export trace CSV
            </button>
            <svg
                role='img'
                aria-label={sensor.label + ' history, ' + data.label}
                className='w-full touch-none bg-secondary/30'
                height={heat ? 18 : 42}
                viewBox='0 0 320 36'
                preserveAspectRatio='none'
                tabIndex={0}
                onKeyDown={(e) => {
                    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                        e.preventDefault()
                        setCursor(
                            Math.max(
                                0,
                                Math.min(
                                    1,
                                    (cursor ?? 0) +
                                        (e.key === 'ArrowRight' ? 1 : -1) *
                                            Math.max(1 / 320, resolution / (end - start)),
                                ),
                            ),
                        )
                    }
                    if (e.key === 'Enter' && match !== undefined) onPoint?.()
                }}
                onBlur={() => setCursor(null)}
                onPointerMove={(e) => setCursor(xAt(e.currentTarget, e.clientX))}
                onPointerLeave={() => setCursor(null)}
                onPointerDown={(e) => {
                    anchor.current = xAt(e.currentTarget, e.clientX)
                    e.currentTarget.setPointerCapture(e.pointerId)
                }}
                onPointerCancel={() => {
                    anchor.current = null
                }}
                onPointerUp={(e) => {
                    const a = anchor.current,
                        b = xAt(e.currentTarget, e.clientX)
                    anchor.current = null
                    if (a !== null && Math.abs(a - b) <= 0.015 && valueAt(start + b * (end - start)) !== undefined)
                        onPoint?.()
                    if (a !== null && Math.abs(a - b) > 0.015)
                        onZoom({
                            from: new Date(domainStart + Math.min(a, b) * (end - start)).toISOString(),
                            to: new Date(domainStart + Math.max(a, b) * (end - start)).toISOString(),
                        })
                }}
            >
                {heat ? (
                    heatBands.map((d, i) => d && <path key={i} d={d} fill={colors.cpu} opacity={0.12 + 0.088 * i} />)
                ) : (
                    <path d={path} stroke={colors[sensor.group]} fill='none' vectorEffect='non-scaling-stroke' />
                )}
                {cursor !== null && (
                    <line
                        x1={cursor * 320}
                        x2={cursor * 320}
                        y1='0'
                        y2='36'
                        stroke='currentColor'
                        vectorEffect='non-scaling-stroke'
                    />
                )}
            </svg>
            <div className='flex justify-between text-muted-foreground'>
                <time>{new Date(start).toLocaleString()}</time>
                <time>{new Date(end).toLocaleString()}</time>
            </div>
        </article>
    )
})
export default function Investigation({
    peer,
    setPeer,
    editComparison,
    family,
    setFamily,
    openWorkload,
    node,
    fleet,
    metrics,
    sampleAt,
    range,
    onZoom,
}: {
    editComparison: (key: string, value: string) => void
    peer: string
    setPeer: (id: string) => void
    family: Family
    setFamily: (family: Family) => void
    openWorkload: (item: WorkloadTarget) => void
    node: NodeInfo
    fleet: NodeInfo[]
    metrics: Reading[]
    sampleAt: string | null
    range: MonitorHistoryRange
    onZoom: ChartTimeZoom
}) {
    const query = useSearchParams()
    const prior = query.get('prior') === '1',
        baseline = query.get('baseline') || ''
    const firstId = query.get('first'),
        secondId = query.get('second')
    const page = Math.max(0, parseInt(query.get('page') || '0', 10) || 0)
    const setPage = (n: number) => editComparison('page', n ? String(n) : '')
    const [cursor, setCursor] = useState<number | null>(null)
    const [windows, setWindows] = useState<WindowData[]>([]),
        [error, setError] = useState(''),
        [revision, setRevision] = useState(0)
    const [snapshot, setSnapshot] = useState(metrics)
    // Keep fluctuating optional channels stable while investigating a fixed history window.
    useEffect(() => {
        if (!snapshot.length && metrics.length) setSnapshot(metrics)
    }, [metrics, snapshot.length])
    const share = query.get('share') === 'allocated' ? 'allocated' : 'host'
    const [peerMetadata, setPeerMetadata] = useState<{ id: string; metrics: Reading[]; error?: string }>()
    const encodedChannels = query.get('channels')
    const mapping = useMemo(() => readChannelMap(encodedChannels, node.id, peer), [encodedChannels, node.id, peer])
    const [channelSearch, setChannelSearch] = useState('')
    const [hostFilter, setHostFilter] = useState('')
    const workloads = node.workloads ?? []
    const first = firstId || workloads[0]?.id
    const second = secondId || workloads.find((w) => w.id !== first)?.id
    const firstItem = workloads.find((w) => w.id === first)
    const secondItem = workloads.find((w) => w.id === second)
    const channels: readonly string[] = sensorFamilies[family]
    const firstName = firstItem?.name,
        secondName = secondItem?.name
    const firstSummary = firstItem ? isWorkloadSummary(firstItem) : false
    const secondSummary = secondItem ? isWorkloadSummary(secondItem) : false
    const sensors = useMemo(() => {
        if (family === 'Workloads') {
            return [
                ...(first && firstName
                    ? workloadHistorySensors({ id: first, name: firstName }, firstSummary, share, snapshot)
                    : []),
                ...(second && secondName && second !== first
                    ? workloadHistorySensors({ id: second, name: secondName }, secondSummary, share, snapshot)
                    : []),
            ]
        }
        return snapshot
            .filter((m) => channels.includes(sensorChannel(m) ?? ''))
            .sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }))
    }, [family, first, firstName, firstSummary, second, secondName, secondSummary, share, snapshot, channels])
    const activePage = Math.min(page, Math.max(0, Math.ceil(sensors.length / 8) - 1))
    const active = useMemo(() => sensors.slice(activePage * 8, activePage * 8 + 8), [sensors, activePage])
    const keyString = active.map((s) => s.key).join(',')
    const matchingPeer = fleet.find((n) => n.id === peer)
    const candidates = fleet
        .filter((n) => n.id !== node.id && n.name.toLowerCase().includes(hostFilter.toLowerCase()))
        .slice(0, 40)
    if (matchingPeer && !candidates.includes(matchingPeer)) candidates.unshift(matchingPeer)
    const peerId = matchingPeer?.id,
        peerName = matchingPeer?.name,
        peerCadence = matchingPeer?.refreshIntervalMs
    useEffect(() => {
        if (!peerId) return
        const controller = new AbortController()
        const request =
            peerId === localNodeId
                ? desktopPlatform()!
                      .localSnapshot()
                      .then((value) => value.sample)
                : monitor<Sample>('/nodes/' + encodeURIComponent(peerId) + '/live', 'GET', undefined, controller.signal)
        request
            .then((sample) => {
                if (!controller.signal.aborted) setPeerMetadata({ id: peerId, metrics: sample.metrics })
            })
            .catch((error) => {
                if (!controller.signal.aborted) setPeerMetadata({ id: peerId, metrics: [], error: String(error) })
            })
        return () => controller.abort()
    }, [peerId])
    const peerChoices = useMemo(() => {
        const choices = new Map<string, { candidates: Reading[]; selected?: Reading }>()
        if (!peerId || peerMetadata?.id !== peerId) return choices
        for (const sensor of active) {
            const candidates = peerMetadata.metrics.filter((candidate) => comparableSensor(sensor, candidate))
            const chosen = mapping.get(sensor.key)
            choices.set(sensor.key, {
                candidates,
                selected:
                    chosen === undefined
                        ? automaticPeerChannel(sensor, candidates)
                        : candidates.find((c) => c.key === chosen),
            })
        }
        return choices
    }, [active, peerId, peerMetadata, mapping])
    const peerKeys = [
        ...new Set([...peerChoices.values()].flatMap(({ selected }) => (selected ? [selected.key] : []))),
    ].join(',')
    const waitingForPeer = !!peerId && peerMetadata?.id !== peerId
    const scales = useMemo(() => {
        const result = new Map<string, { min: number; max: number }>()
        for (const sensor of active) {
            const scale = result.get(sensor.unit) ?? { min: 0, max: sensor.unit === '%' ? 100 : 1 }
            for (const w of windows)
                for (const p of w.batch.series[
                    w.id === peerId ? (peerChoices.get(sensor.key)?.selected?.key ?? '') : sensor.key
                ] ?? []) {
                    scale.min = Math.min(scale.min, p.min)
                    scale.max = Math.max(scale.max, p.max)
                }
            result.set(sensor.unit, scale)
        }
        return result
    }, [active, windows, peerId, peerChoices])
    useEffect(() => {
        const controller = new AbortController()
        setWindows([])
        setError('')
        if (!keyString || waitingForPeer) return
        const { start, end } = timeRangeBounds(range),
            keys = keyString.split(',')
        const targets = [{ id: node.id, keys, label: node.name, start, end, cadence: node.refreshIntervalMs ?? 1000 }]
        if (peerId && peerKeys)
            targets.push({
                id: peerId,
                keys: peerKeys.split(','),
                label: peerName!,
                start,
                end,
                cadence: peerCadence ?? 1000,
            })
        const baselineStart = Date.parse(baseline)
        const offset = Number.isFinite(baselineStart) ? start - baselineStart : end - start
        if (prior)
            targets.push({
                ...targets[0]!,
                label: node.name + ' · comparison period',
                start: start - offset,
                end: end - offset,
            })
        Promise.allSettled(
            targets.map(async (t) => ({
                ...t,
                batch: await loadHistory(t.id, t.keys, t.start, t.end, controller.signal),
            })),
        ).then((results) => {
            if (controller.signal.aborted) return
            const loaded: WindowData[] = []
            const failures: string[] = []
            results.forEach((result, index) => {
                if (result.status === 'fulfilled') loaded.push(result.value)
                else failures.push(targets[index]!.label + ': ' + String(result.reason))
            })
            // Keep the primary time domain even when a secondary host fails.
            if (results[0]?.status === 'fulfilled') setWindows(loaded)
            setError(failures.join(' · '))
        })
        return () => controller.abort()
    }, [
        baseline,
        keyString,
        peerKeys,
        waitingForPeer,
        range,
        peerId,
        peerName,
        peerCadence,
        prior,
        node.id,
        node.name,
        node.refreshIntervalMs,
        revision,
    ])
    return (
        <section className='space-y-3'>
            <div className='flex flex-wrap gap-2'>
                <select
                    className='outline-btn'
                    aria-label='Sensor family'
                    value={family}
                    onChange={(e) => {
                        setFamily(e.target.value as Family)
                        setPage(0)
                    }}
                >
                    {Object.keys(sensorFamilies).map((f) => (
                        <option key={f}>{f}</option>
                    ))}
                </select>
                {fleet.length > 40 && (
                    <input
                        aria-label='Search comparison hosts'
                        className='outline-btn'
                        placeholder='Search comparison hosts'
                        value={hostFilter}
                        onChange={(event) => setHostFilter(event.target.value)}
                    />
                )}
                <select
                    className='outline-btn'
                    aria-label='Compare host'
                    value={peerId ?? ''}
                    onChange={(e) => setPeer(e.target.value)}
                >
                    <option value=''>Compare host…</option>
                    {candidates.map((n) => (
                        <option key={n.id} value={n.id}>
                            {n.name}
                        </option>
                    ))}
                </select>
                <label>
                    <input
                        type='checkbox'
                        checked={prior}
                        onChange={(e) => editComparison('prior', e.target.checked ? '1' : '')}
                    />{' '}
                    Compare time periods
                </label>
                {prior && (
                    <label className='text-xs'>
                        Comparison start (defaults to preceding period){' '}
                        <input
                            className='outline-btn'
                            type='datetime-local'
                            value={
                                Number.isFinite(Date.parse(baseline))
                                    ? localTimestamp(new Date(baseline)).replace(' ', 'T')
                                    : ''
                            }
                            onChange={(e) => {
                                const at = Date.parse(e.target.value)
                                editComparison('baseline', Number.isFinite(at) ? new Date(at).toISOString() : '')
                            }}
                        />
                    </label>
                )}
                <button
                    className='outline-btn'
                    onClick={() => {
                        setSnapshot(metrics)
                        setRevision(revision + 1)
                    }}
                >
                    Refresh history
                </button>
            </div>
            {family === 'CPU' && (
                <p>
                    {node.workload
                        ? 'CPU utilization is a percentage of the workload CPU capacity (' +
                          fmt(snapshot.find((m) => m.key === 'cpu.capacity')?.value, 'cores') +
                          ').'
                        : 'Host utilization is a percentage of total capacity.'}{' '}
                    Each logical core ranges from 0 to 100%. Reported cores:{' '}
                    {sensors.filter((s) => sensorChannel(s) === 'Logical core heatmap').length}.
                </p>
            )}
            {family === 'Workloads' && (
                <div className='space-y-2'>
                    <p>
                        Leaf history records CPU and memory as percentages of host capacity or workload allocation.
                        Aggregate history records CPU cores and memory bytes.
                    </p>
                    <label className='text-xs'>
                        Leaf percentages{' '}
                        <select
                            className='outline-btn'
                            value={share}
                            onChange={(event) => editComparison('share', event.target.value)}
                        >
                            <option value='host'>Share of host</option>
                            <option value='allocated'>Share of allocation</option>
                        </select>
                    </label>
                    <div className='flex flex-wrap gap-2'>
                        <WorkloadPicker
                            label='First workload'
                            value={first}
                            exclude={second}
                            workloads={workloads}
                            onChange={(id) => editComparison('first', id)}
                        />
                        <WorkloadPicker
                            label='Second workload'
                            value={second}
                            exclude={first}
                            workloads={workloads}
                            onChange={(id) => editComparison('second', id)}
                        />
                    </div>
                </div>
            )}
            {family === 'Availability' && (
                <p>Uptime records observed samples. Availability between samples is unknown.</p>
            )}
            {family === 'Memory' && sensors.some((m) => m.key === 'memory.pressure.level') && (
                <p>macOS pressure levels are 1 (normal), 2 (warning) and 4 (critical).</p>
            )}
            {family === 'Environment' && (
                <p>Energy counters and estimated session energy are per sensor. Their scopes can overlap.</p>
            )}
            <div className='text-xs text-muted-foreground'>
                {(family === 'Workloads' ? [] : channels)
                    .filter((c) => !sensors.some((s) => sensorChannel(s) === c))
                    .map((c) => (
                        <span className='mr-3' key={c}>
                            {c} · Unreported
                        </span>
                    ))}
            </div>
            {sensors.length > 8 && (
                <div className='flex items-center gap-2'>
                    <button className='outline-btn' disabled={!activePage} onClick={() => setPage(activePage - 1)}>
                        Previous
                    </button>
                    Channels {activePage * 8 + 1}–{Math.min(sensors.length, (activePage + 1) * 8)} of {sensors.length}
                    <button
                        className='outline-btn'
                        disabled={(activePage + 1) * 8 >= sensors.length}
                        onClick={() => setPage(activePage + 1)}
                    >
                        Next
                    </button>
                </div>
            )}
            {error && <p role='alert'>{error}</p>}
            {!!active.length && !windows.length && !error && <p role='status'>Loading history…</p>}
            {waitingForPeer && <p role='status'>Loading comparison host channels…</p>}
            {peerMetadata?.id === peerId && peerMetadata?.error && <p role='alert'>{peerMetadata.error}</p>}
            {peerId && [...peerChoices.values()].some((choice) => choice.candidates.length > 40) && (
                <input
                    className='outline-btn'
                    placeholder='Filter comparison channels'
                    aria-label='Filter comparison channels'
                    value={channelSearch}
                    onChange={(e) => setChannelSearch(e.target.value)}
                />
            )}
            {active.map((sensor) => {
                const current = metrics.find((m) => m.key === sensor.key)
                const choice = peerChoices.get(sensor.key)
                const candidates =
                    choice?.candidates
                        .filter((c) => (c.label + ' ' + c.key).toLowerCase().includes(channelSearch.toLowerCase()))
                        .slice(0, 40) ?? []
                if (choice?.selected && !candidates.includes(choice.selected)) candidates.unshift(choice.selected)
                const workload =
                    family === 'Workloads' ? node.workloads?.find((w) => sensor.key.startsWith(w.id + '.')) : undefined
                return (
                    <section key={sensor.key}>
                        {workload && (
                            <button className='text-primary' onClick={() => openWorkload(workload)}>
                                Open {workload.name}
                            </button>
                        )}
                        <p className='text-xs'>
                            {sensorChannel(sensor)} · Current {fmt(current?.value, sensor.unit)}
                            {sampleAt && ' · ' + new Date(sampleAt).toLocaleString()}
                            {current?.value == null && ' · ' + (current?.reason ?? 'No current reading')}
                        </p>
                        {choice &&
                            (choice.candidates.length ? (
                                <label className='text-xs'>
                                    {peerName} channel for {sensor.label}{' '}
                                    <select
                                        className='outline-btn'
                                        aria-label={peerName + ' channel for ' + sensor.key}
                                        value={choice.selected?.key ?? ''}
                                        onChange={(e) =>
                                            editComparison(
                                                'channels',
                                                writeChannelMap(node.id, peer, mapping, sensor.key, e.target.value),
                                            )
                                        }
                                    >
                                        <option value=''>Choose a comparable channel</option>
                                        {candidates.map((c) => (
                                            <option key={c.key} value={c.key}>
                                                {c.label} · {c.key}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                            ) : (
                                <p className='text-xs'>{peerName} · No comparable reported channel</p>
                            ))}
                        {windows.map((w, i) => {
                            const reading = w.id === peerId ? choice?.selected : sensor
                            if (!reading) return null
                            return (
                                <Trace
                                    key={i}
                                    data={w}
                                    scale={scales.get(sensor.unit)!}
                                    onPoint={workload && w.id === node.id ? () => openWorkload(workload) : undefined}
                                    sensor={reading}
                                    cursor={cursor}
                                    setCursor={setCursor}
                                    onZoom={(next) => {
                                        if (prior && windows.length > 1 && windows.at(-1)?.id === node.id)
                                            editComparison(
                                                'baseline',
                                                new Date(
                                                    Date.parse(next.from) -
                                                        (windows[0]!.start - windows[windows.length - 1]!.start),
                                                ).toISOString(),
                                            )
                                        onZoom(next)
                                    }}
                                    domainStart={windows[0]!.start}
                                />
                            )
                        })}
                    </section>
                )
            })}
        </section>
    )
}

function WorkloadPicker({
    label,
    value,
    exclude,
    workloads,
    onChange,
}: {
    label: string
    value: string | undefined
    exclude: string | undefined
    workloads: NonNullable<NodeInfo['workloads']>
    onChange: (id: string) => void
}) {
    const [filter, setFilter] = useState('')
    const candidates = workloads
        .filter((w) => w.id !== exclude && w.name.toLowerCase().includes(filter.toLowerCase()))
        .slice(0, 40)
    const selected = workloads.find((w) => w.id === value)
    if (selected && !candidates.includes(selected)) candidates.unshift(selected)
    return (
        <label className='flex flex-col gap-1 text-xs'>
            {label}
            {workloads.length > 40 && (
                <input
                    aria-label={'Search ' + label.toLowerCase()}
                    placeholder='Search workloads'
                    value={filter}
                    onChange={(e) => setFilter(e.target.value)}
                />
            )}
            <select
                aria-label={label}
                className='outline-btn'
                value={value ?? ''}
                onChange={(e) => onChange(e.target.value)}
            >
                {!value && <option value=''>No workload</option>}
                {candidates.map((w) => (
                    <option key={w.id} value={w.id}>
                        {w.name}
                    </option>
                ))}
            </select>
        </label>
    )
}
