'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { LuClock3, LuHistory, LuInfo, LuRefreshCw, LuSearch, LuX } from 'react-icons/lu'
import type { ProcessHistoryResponse } from '@fullstack-starter/shared'
import { desktopPlatform } from '@/lib/native/desktop'
import { fmt, monitor, type NodeInfo } from '../data'
import {
    HISTORY_RANGE_PRESETS,
    NOT_AMONG_BUSIEST_LABEL,
    alignToMinuteMs,
    filterHistoryEntries,
    formatProcessCoverage,
    formatSelectionRule,
    formatSeriesCpuLabel,
    formatSeriesMemoryLabel,
    parseMinuteInput,
    resolveHistoryWindow,
    summarizeSeriesPresence,
    toDateTimeLocalValue,
    type HistoryRangePreset,
} from './task-history-model'

function formatMinuteTick(timestampMs: number, spanMs: number): string {
    const date = new Date(timestampMs)
    return date.toLocaleString(
        undefined,
        spanMs >= 24 * 60 * 60_000
            ? { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }
            : { hour: '2-digit', minute: '2-digit', hour12: false },
    )
}

function formatBytes(value: number): string {
    return fmt(value, 'B')
}

export interface TaskHistoryTabProps {
    node: NodeInfo
    local: boolean
    initialAt?: string
}

export default function TaskHistoryTab({ node, local, initialAt }: TaskHistoryTabProps) {
    const initialMinuteMs = useMemo(() => parseMinuteInput(initialAt), [initialAt])
    const [preset, setPreset] = useState<HistoryRangePreset>(initialMinuteMs != null ? 'minute' : '1h')
    const [focusMinuteMs, setFocusMinuteMs] = useState<number>(
        () => initialMinuteMs ?? alignToMinuteMs(Date.now() - 60_000),
    )
    const [selectedName, setSelectedName] = useState<string | null>(null)
    const [search, setSearch] = useState('')
    const [data, setData] = useState<ProcessHistoryResponse | null>(null)
    const [loading, setLoading] = useState(false)
    const [error, setError] = useState('')

    useEffect(() => {
        const parsed = parseMinuteInput(initialAt)
        if (parsed != null) {
            setFocusMinuteMs(parsed)
            setPreset('minute')
        }
    }, [initialAt])

    const windowBounds = useMemo(() => resolveHistoryWindow(preset, focusMinuteMs), [preset, focusMinuteMs])
    const windowSpanMs = windowBounds.toMs - windowBounds.fromMs

    const fetchHistory = useCallback(
        async (signal?: AbortSignal) => {
            setLoading(true)
            setError('')
            try {
                if (local) {
                    const platform = desktopPlatform()
                    if (!platform?.localProcessHistory) {
                        throw new Error('Local process history requires a newer NodeStats desktop build.')
                    }
                    const next = await platform.localProcessHistory(
                        windowBounds.fromMs,
                        windowBounds.toMs,
                        selectedName ?? undefined,
                        40,
                    )
                    if (!signal?.aborted) setData(next)
                } else {
                    const params = new URLSearchParams({
                        from: new Date(windowBounds.fromMs).toISOString(),
                        to: new Date(windowBounds.toMs).toISOString(),
                    })
                    if (selectedName) params.set('name', selectedName)
                    const path = `/nodes/${encodeURIComponent(node.id)}/processes/history?${params.toString()}`
                    const next = await monitor<ProcessHistoryResponse>(path, 'GET', undefined, signal)
                    if (!signal?.aborted) setData(next)
                }
            } catch (err) {
                if (!signal?.aborted) {
                    setError(err instanceof Error ? err.message : 'Could not load process history.')
                }
            } finally {
                if (!signal?.aborted) setLoading(false)
            }
        },
        [local, node.id, selectedName, windowBounds.fromMs, windowBounds.toMs],
    )

    useEffect(() => {
        const controller = new AbortController()
        void fetchHistory(controller.signal)
        return () => controller.abort()
    }, [fetchHistory])

    const entries = useMemo(() => filterHistoryEntries(data?.entries ?? [], search), [data?.entries, search])
    const series = useMemo(() => data?.series ?? [], [data?.series])
    const presence = useMemo(() => summarizeSeriesPresence(series), [series])
    const chartData = useMemo(
        () =>
            series.map((point) => ({
                t: point.bucketStartMs,
                cpuAvg: point.present ? point.cpuAvg : null,
                cpuPeak: point.present ? point.cpuPeak : null,
                memoryPeak: point.present ? point.memoryPeak : null,
                present: point.present,
                seenSamples: point.seenSamples,
                sampleCount: point.sampleCount,
            })),
        [series],
    )

    return (
        <div className='grid gap-3.5' aria-label='Process history'>
            <div className='flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-[#2a2d36] bg-[#181a20] p-3'>
                <div className='flex flex-wrap items-center gap-1.5' role='group' aria-label='History time range'>
                    {HISTORY_RANGE_PRESETS.map((item) => (
                        <button
                            key={item.id}
                            type='button'
                            aria-pressed={preset === item.id}
                            onClick={() => setPreset(item.id)}
                            className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
                                preset === item.id
                                    ? 'border-primary/50 bg-primary/20 text-[#ffc5a6]'
                                    : 'border-[#32343c] bg-[#131418] text-muted-foreground hover:border-[#464954] hover:text-foreground'
                            }`}
                        >
                            {item.label}
                        </button>
                    ))}
                </div>

                <div className='flex flex-wrap items-center gap-2'>
                    <label className='inline-flex items-center gap-1.5 text-xs text-muted-foreground'>
                        <LuClock3 className='size-3.5 shrink-0' aria-hidden='true' />
                        <span>Minute</span>
                        <input
                            type='datetime-local'
                            aria-label='Inspect minute'
                            value={toDateTimeLocalValue(focusMinuteMs)}
                            onChange={(event) => {
                                const parsed = parseMinuteInput(event.target.value)
                                if (parsed != null) {
                                    setFocusMinuteMs(parsed)
                                    setPreset('minute')
                                }
                            }}
                            className='rounded-lg border border-[#32343c] bg-[#111215] px-2 py-1 font-mono text-xs text-foreground outline-none focus:border-primary/60'
                        />
                    </label>
                    <button
                        type='button'
                        onClick={() => void fetchHistory()}
                        disabled={loading}
                        className='inline-flex h-7 items-center gap-1 rounded-lg border border-[#32343c] bg-[#131418] px-2.5 text-xs text-muted-foreground hover:border-[#464954] hover:text-foreground disabled:opacity-50'
                    >
                        <LuRefreshCw className={`size-3 ${loading ? 'animate-spin' : ''}`} aria-hidden='true' />
                        <span>Reload</span>
                    </button>
                </div>
            </div>

            <div className='flex flex-wrap items-start justify-between gap-2 rounded-lg border border-sky-500/25 bg-sky-500/8 px-3 py-2 text-xs text-sky-100/90'>
                <div className='flex items-start gap-2'>
                    <LuInfo className='mt-0.5 size-3.5 shrink-0 text-sky-300' aria-hidden='true' />
                    <p>
                        History stores minute summaries of the busiest processes (no command lines, paths, or user
                        names). An app missing from a minute means <strong>not among the busiest</strong>, never zero.
                        {data?.selection && (
                            <span className='ml-1 text-sky-200/75'>{formatSelectionRule(data.selection)}.</span>
                        )}
                    </p>
                </div>
                {data && (
                    <span className='shrink-0 font-mono text-[11px] text-sky-200/85'>
                        {data.bucketCount} min · {data.totalSamples} samples
                    </span>
                )}
            </div>

            {error && (
                <p
                    role='alert'
                    className='rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-300'
                >
                    {error}
                </p>
            )}

            {selectedName && (
                <section
                    className='grid gap-3 rounded-xl border border-primary/35 bg-[#181920] p-3.5'
                    aria-label={`Process history for ${selectedName}`}
                >
                    <div className='flex flex-wrap items-center justify-between gap-2'>
                        <div className='flex flex-wrap items-center gap-2'>
                            <LuHistory className='size-4 text-primary' aria-hidden='true' />
                            <h2 className='text-sm font-semibold text-foreground'>{selectedName}</h2>
                            {data?.selectedEntry ? (
                                <span className='rounded-full border border-[#32343c] bg-[#121318] px-2 py-0.5 font-mono text-[11px] text-muted-foreground'>
                                    Coverage{' '}
                                    {formatProcessCoverage(
                                        data.selectedEntry.seenSamples,
                                        data.selectedEntry.totalSamples,
                                    )}
                                </span>
                            ) : (
                                <span className='rounded-full border border-amber-500/35 bg-amber-500/10 px-2 py-0.5 text-[11px] text-amber-200'>
                                    {NOT_AMONG_BUSIEST_LABEL} in this window
                                </span>
                            )}
                        </div>
                        <button
                            type='button'
                            onClick={() => setSelectedName(null)}
                            className='inline-flex items-center gap-1 rounded-md border border-[#32343c] bg-[#131418] px-2 py-1 text-xs text-muted-foreground hover:text-foreground'
                        >
                            <LuX className='size-3' aria-hidden='true' />
                            <span>Clear</span>
                        </button>
                    </div>

                    {series.length > 0 && (
                        <>
                            <div className='grid gap-3 lg:grid-cols-2'>
                                <div className='rounded-lg border border-[#272932] bg-[#121317] p-2.5'>
                                    <div className='mb-1.5 flex items-center justify-between text-[11px] text-muted-foreground'>
                                        <span>CPU avg / peak (%)</span>
                                        <span className='font-mono'>
                                            {presence.presentMinutes}/{presence.totalMinutes} min seen
                                        </span>
                                    </div>
                                    <div className='h-36'>
                                        <ResponsiveContainer width='100%' height='100%'>
                                            <AreaChart
                                                data={chartData}
                                                margin={{ top: 6, right: 8, bottom: 0, left: 0 }}
                                            >
                                                <CartesianGrid
                                                    vertical={false}
                                                    stroke='#2a2c35'
                                                    strokeDasharray='3 4'
                                                />
                                                <XAxis
                                                    dataKey='t'
                                                    type='number'
                                                    scale='time'
                                                    domain={['dataMin', 'dataMax']}
                                                    tickFormatter={(v) => formatMinuteTick(Number(v), windowSpanMs)}
                                                    stroke='#8b8e99'
                                                    tick={{ fontSize: 10 }}
                                                    tickLine={false}
                                                    axisLine={false}
                                                />
                                                <YAxis
                                                    stroke='#8b8e99'
                                                    tick={{ fontSize: 10 }}
                                                    tickLine={false}
                                                    axisLine={false}
                                                    width={36}
                                                />
                                                <Tooltip
                                                    isAnimationActive={false}
                                                    content={({ active, payload }) => {
                                                        const row = payload?.[0]?.payload as
                                                            (typeof chartData)[number] | undefined
                                                        if (!active || !row) return null
                                                        return (
                                                            <div className='rounded-md border border-[#32343c] bg-[#121317] px-2.5 py-1.5 text-xs shadow-lg'>
                                                                <div className='font-mono text-[10px] text-muted-foreground'>
                                                                    {new Date(row.t).toLocaleString()}
                                                                </div>
                                                                {row.present && row.cpuAvg != null ? (
                                                                    <div className='mt-0.5 font-mono text-foreground'>
                                                                        Avg {row.cpuAvg.toFixed(1)}% · Peak{' '}
                                                                        {(row.cpuPeak ?? row.cpuAvg).toFixed(1)}%
                                                                    </div>
                                                                ) : (
                                                                    <div className='mt-0.5 text-amber-200'>
                                                                        {NOT_AMONG_BUSIEST_LABEL}
                                                                    </div>
                                                                )}
                                                            </div>
                                                        )
                                                    }}
                                                />
                                                <Area
                                                    dataKey='cpuPeak'
                                                    type='linear'
                                                    stroke='#ff8248'
                                                    strokeDasharray='3 3'
                                                    strokeWidth={1}
                                                    fill='none'
                                                    connectNulls={false}
                                                    isAnimationActive={false}
                                                />
                                                <Area
                                                    dataKey='cpuAvg'
                                                    type='linear'
                                                    stroke='#ff8248'
                                                    strokeWidth={2}
                                                    fill='#ff8248'
                                                    fillOpacity={0.18}
                                                    connectNulls={false}
                                                    isAnimationActive={false}
                                                />
                                            </AreaChart>
                                        </ResponsiveContainer>
                                    </div>
                                </div>

                                <div className='rounded-lg border border-[#272932] bg-[#121317] p-2.5'>
                                    <div className='mb-1.5 flex items-center justify-between text-[11px] text-muted-foreground'>
                                        <span>Memory peak</span>
                                        <span className='font-mono'>
                                            {presence.missingMinutes > 0
                                                ? `${presence.missingMinutes} min not among busiest`
                                                : 'Seen every recorded minute'}
                                        </span>
                                    </div>
                                    <div className='h-36'>
                                        <ResponsiveContainer width='100%' height='100%'>
                                            <AreaChart
                                                data={chartData}
                                                margin={{ top: 6, right: 8, bottom: 0, left: 0 }}
                                            >
                                                <CartesianGrid
                                                    vertical={false}
                                                    stroke='#2a2c35'
                                                    strokeDasharray='3 4'
                                                />
                                                <XAxis
                                                    dataKey='t'
                                                    type='number'
                                                    scale='time'
                                                    domain={['dataMin', 'dataMax']}
                                                    tickFormatter={(v) => formatMinuteTick(Number(v), windowSpanMs)}
                                                    stroke='#8b8e99'
                                                    tick={{ fontSize: 10 }}
                                                    tickLine={false}
                                                    axisLine={false}
                                                />
                                                <YAxis
                                                    stroke='#8b8e99'
                                                    tick={{ fontSize: 10 }}
                                                    tickLine={false}
                                                    axisLine={false}
                                                    width={56}
                                                    tickFormatter={(v) => formatBytes(Number(v))}
                                                />
                                                <Tooltip
                                                    isAnimationActive={false}
                                                    content={({ active, payload }) => {
                                                        const row = payload?.[0]?.payload as
                                                            (typeof chartData)[number] | undefined
                                                        if (!active || !row) return null
                                                        return (
                                                            <div className='rounded-md border border-[#32343c] bg-[#121317] px-2.5 py-1.5 text-xs shadow-lg'>
                                                                <div className='font-mono text-[10px] text-muted-foreground'>
                                                                    {new Date(row.t).toLocaleString()}
                                                                </div>
                                                                {row.present && row.memoryPeak != null ? (
                                                                    <div className='mt-0.5 font-mono text-foreground'>
                                                                        {formatBytes(row.memoryPeak)}
                                                                    </div>
                                                                ) : (
                                                                    <div className='mt-0.5 text-amber-200'>
                                                                        {NOT_AMONG_BUSIEST_LABEL}
                                                                    </div>
                                                                )}
                                                            </div>
                                                        )
                                                    }}
                                                />
                                                <Area
                                                    dataKey='memoryPeak'
                                                    type='linear'
                                                    stroke='#38bdf8'
                                                    strokeWidth={2}
                                                    fill='#38bdf8'
                                                    fillOpacity={0.18}
                                                    connectNulls={false}
                                                    isAnimationActive={false}
                                                />
                                            </AreaChart>
                                        </ResponsiveContainer>
                                    </div>
                                </div>
                            </div>

                            <div className='max-h-48 overflow-auto rounded-lg border border-[#262831]'>
                                <table className='w-full border-collapse text-left text-xs'>
                                    <thead className='sticky top-0 bg-[#14161b] text-[11px] uppercase tracking-wide text-muted-foreground'>
                                        <tr>
                                            <th className='px-3 py-1.5'>Minute</th>
                                            <th className='px-3 py-1.5'>CPU</th>
                                            <th className='px-3 py-1.5'>Memory peak</th>
                                            <th className='px-3 py-1.5'>Coverage</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {series.map((point) => (
                                            <tr key={point.at} className='border-t border-[#22242c]'>
                                                <td className='whitespace-nowrap px-3 py-1.5 font-mono text-[11px] text-muted-foreground'>
                                                    {new Date(point.bucketStartMs).toLocaleString(undefined, {
                                                        month: 'short',
                                                        day: 'numeric',
                                                        hour: '2-digit',
                                                        minute: '2-digit',
                                                        hour12: false,
                                                    })}
                                                </td>
                                                <td
                                                    className={`px-3 py-1.5 font-mono text-[11px] ${
                                                        point.present ? 'text-foreground' : 'italic text-amber-200/80'
                                                    }`}
                                                >
                                                    {formatSeriesCpuLabel(point)}
                                                </td>
                                                <td
                                                    className={`px-3 py-1.5 font-mono text-[11px] ${
                                                        point.present ? 'text-foreground' : 'italic text-amber-200/80'
                                                    }`}
                                                >
                                                    {formatSeriesMemoryLabel(point, formatBytes)}
                                                </td>
                                                <td className='px-3 py-1.5 font-mono text-[11px] text-muted-foreground'>
                                                    {point.present && point.seenSamples != null
                                                        ? formatProcessCoverage(point.seenSamples, point.sampleCount)
                                                        : `0 / ${point.sampleCount} (${NOT_AMONG_BUSIEST_LABEL.toLowerCase()})`}
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        </>
                    )}
                </section>
            )}

            <div className='flex flex-wrap items-center justify-between gap-2'>
                <div className='relative flex min-w-[220px] flex-1 items-center rounded-lg border border-[#32343c] bg-[#111215] focus-within:border-primary/60 sm:max-w-xs'>
                    <LuSearch
                        className='pointer-events-none ml-2.5 size-3.5 shrink-0 text-muted-foreground'
                        aria-hidden='true'
                    />
                    <input
                        type='search'
                        aria-label='Filter history processes'
                        placeholder='Filter app or process name…'
                        value={search}
                        onChange={(event) => setSearch(event.target.value)}
                        className='min-w-0 flex-1 bg-transparent px-2 py-1.5 text-xs text-foreground outline-none placeholder:text-muted-foreground/70'
                    />
                    {search && (
                        <button
                            type='button'
                            aria-label='Clear history filter'
                            className='mr-1.5 rounded p-1 text-muted-foreground hover:text-foreground'
                            onClick={() => setSearch('')}
                        >
                            <LuX className='size-3' aria-hidden='true' />
                        </button>
                    )}
                </div>
                <span className='text-[11px] text-muted-foreground'>
                    {preset === 'minute'
                        ? `Showing minute ${new Date(windowBounds.fromMs).toLocaleString(undefined, {
                              month: 'short',
                              day: 'numeric',
                              hour: '2-digit',
                              minute: '2-digit',
                              hour12: false,
                          })}`
                        : `Showing ${new Date(windowBounds.fromMs).toLocaleString(undefined, {
                              month: 'short',
                              day: 'numeric',
                              hour: '2-digit',
                              minute: '2-digit',
                              hour12: false,
                          })} – ${new Date(windowBounds.toMs).toLocaleString(undefined, {
                              month: 'short',
                              day: 'numeric',
                              hour: '2-digit',
                              minute: '2-digit',
                              hour12: false,
                          })}`}
                </span>
            </div>

            {loading && !data ? (
                <p role='status' className='py-6 text-center text-sm text-muted-foreground'>
                    Loading process history…
                </p>
            ) : entries.length === 0 ? (
                <div className='rounded-xl border border-[#2d2f36] bg-[#18191e] p-5 text-center text-sm text-muted-foreground'>
                    {search
                        ? `No recorded entries match "${search}". Missing entries are not among the busiest.`
                        : 'No process history was recorded for this time window yet.'}
                </div>
            ) : (
                <div className='overflow-x-auto rounded-xl border border-[#2b2d35] bg-[#15161b]'>
                    <table className='w-full border-collapse text-left text-xs'>
                        <thead className='bg-[#1a1c22] text-[11px] uppercase tracking-wide text-muted-foreground'>
                            <tr>
                                <th className='px-3 py-2'>App / Process</th>
                                <th className='px-3 py-2 text-right'>CPU avg</th>
                                <th className='px-3 py-2 text-right'>CPU peak</th>
                                <th className='px-3 py-2 text-right'>Memory peak</th>
                                <th className='px-3 py-2 text-right'>Disk I/O</th>
                                <th className='px-3 py-2 text-right'>Network</th>
                                <th className='px-3 py-2 text-right'>Max procs</th>
                                <th className='px-3 py-2 text-right'>Coverage</th>
                            </tr>
                        </thead>
                        <tbody>
                            {entries.map((entry) => {
                                const selected = selectedName === entry.name
                                return (
                                    <tr
                                        key={entry.name}
                                        onClick={() => setSelectedName(selected ? null : entry.name)}
                                        className={`cursor-pointer border-t border-[#23252c] transition-colors ${
                                            selected ? 'bg-primary/12' : 'hover:bg-[#1c1e26]'
                                        }`}
                                    >
                                        <td className='max-w-[260px] truncate px-3 py-2 font-medium text-foreground'>
                                            {entry.name}
                                        </td>
                                        <td className='px-3 py-2 text-right font-mono tabular-nums text-foreground'>
                                            {entry.cpuAvg.toFixed(1)}%
                                        </td>
                                        <td className='px-3 py-2 text-right font-mono tabular-nums text-muted-foreground'>
                                            {entry.cpuPeak.toFixed(1)}%
                                        </td>
                                        <td className='px-3 py-2 text-right font-mono tabular-nums text-foreground'>
                                            {formatBytes(entry.memoryPeak)}
                                        </td>
                                        <td className='px-3 py-2 text-right font-mono tabular-nums text-muted-foreground'>
                                            {formatBytes(entry.diskBytes)}
                                        </td>
                                        <td className='px-3 py-2 text-right font-mono tabular-nums text-muted-foreground'>
                                            {formatBytes(entry.networkBytes)}
                                        </td>
                                        <td className='px-3 py-2 text-right font-mono tabular-nums text-muted-foreground'>
                                            {entry.maxProcesses}
                                        </td>
                                        <td className='whitespace-nowrap px-3 py-2 text-right font-mono text-[11px] tabular-nums text-muted-foreground'>
                                            {formatProcessCoverage(entry.seenSamples, entry.totalSamples)}
                                        </td>
                                    </tr>
                                )
                            })}
                        </tbody>
                    </table>
                </div>
            )}
        </div>
    )
}
