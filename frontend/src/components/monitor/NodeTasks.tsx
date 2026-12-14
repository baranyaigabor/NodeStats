'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import {
    LuActivity,
    LuAppWindow,
    LuArrowDown,
    LuArrowUp,
    LuArrowUpDown,
    LuCheck,
    LuClock3,
    LuCopy,
    LuCpu,
    LuHardDrive,
    LuLayers,
    LuMemoryStick,
    LuPause,
    LuPlay,
    LuRefreshCw,
    LuSearch,
    LuShieldAlert,
    LuTerminal,
    LuX,
} from 'react-icons/lu'
import {
    capabilityGate,
    formatRefreshInterval,
    type MonitorTaskProcess,
    type MonitorTasks,
    type MonitorTaskTarget,
} from '@fullstack-starter/shared'
import { desktopPlatform } from '@/lib/native/desktop'
import { Button } from '@/components/ui/button'

const TASK_MANAGER_REFRESH_MS = 1000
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
import { fmt, monitor, online, type NodeInfo, type Sample } from './data'
import TaskManagerHostMetrics from './TaskManagerHostMetrics'

const jobMessages: Record<NonNullable<MonitorTasks['job']>['status'], string> = {
    queued: 'Waiting for the node',
    sent: 'Waiting for the result',
    expired: 'Request expired before delivery',
    unknown: 'The node did not report a result',
    stopped: 'Force quit accepted by the host',
    unavailable: 'The process changed or could no longer be force quit',
    failed: 'The host could not force quit this process',
}

type SortKey = 'name' | 'status' | 'user' | 'pid' | 'cpu' | 'memory' | 'gpu' | 'network' | 'disk' | 'runTime'
type FilterCategory = 'all' | 'active' | 'apps' | 'memory' | 'io'

const badgeTones = [
    'border-[#ff8248]/35 bg-[#ff8248]/15 text-[#ff9f6e]',
    'border-sky-400/35 bg-sky-500/15 text-sky-300',
    'border-violet-400/35 bg-violet-500/15 text-violet-300',
    'border-emerald-400/35 bg-emerald-500/15 text-emerald-300',
    'border-amber-400/35 bg-amber-500/15 text-amber-300',
    'border-rose-400/35 bg-rose-500/15 text-rose-300',
] as const

const statusStyles: Record<string, string> = {
    Running: 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300',
    Sleeping: 'border-sky-500/30 bg-sky-500/12 text-sky-300',
    Idle: 'border-slate-500/30 bg-slate-500/15 text-slate-300',
    Stopped: 'border-amber-500/35 bg-amber-500/15 text-amber-300',
    Zombie: 'border-rose-500/40 bg-rose-500/15 text-rose-300',
    Waiting: 'border-violet-500/35 bg-violet-500/15 text-violet-300',
}

function hashTone(seed: string) {
    let hash = 0
    for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0
    return badgeTones[hash % badgeTones.length]
}

function formatRunTime(seconds?: number) {
    if (seconds == null || !Number.isFinite(seconds)) return '—'
    const total = Math.max(0, Math.floor(seconds))
    const days = Math.floor(total / 86400)
    const hours = Math.floor((total % 86400) / 3600)
    const minutes = Math.floor((total % 3600) / 60)
    const secs = total % 60
    if (days > 0) return `${days}d ${hours}h`
    if (hours > 0) return `${hours}h ${minutes}m`
    if (minutes > 0) return `${minutes}m ${secs}s`
    return `${secs}s`
}

function cpuHeatColor(cpu: number) {
    if (cpu >= 80) return { text: 'text-rose-400', bar: 'bg-gradient-to-r from-orange-500 to-rose-500' }
    if (cpu >= 35) return { text: 'text-[#ff925c]', bar: 'bg-gradient-to-r from-amber-500 to-[#ff8248]' }
    if (cpu >= 10) return { text: 'text-amber-300', bar: 'bg-amber-400' }
    return { text: 'text-emerald-300', bar: 'bg-emerald-400/80' }
}

function processKey(item: Pick<MonitorTaskProcess, 'pid' | 'started'>) {
    return `${item.pid}:${item.started}`
}

function addReadings(read: number | undefined, written: number | undefined) {
    return read == null && written == null ? undefined : (read ?? 0) + (written ?? 0)
}

function compareReadings(a: number | undefined, b: number | undefined, direction: number) {
    if (a == null) return b == null ? 0 : 1
    if (b == null) return -1
    return (a - b) * direction
}

function ProcessTransfer({
    received,
    sent,
    unit,
    labels,
}: {
    received?: number
    sent?: number
    unit: 'B' | 'B/s'
    labels: readonly [string, string]
}) {
    if (received == null && sent == null) {
        return (
            <span className='text-muted-foreground' title='Unavailable' aria-label='Unavailable'>
                —
            </span>
        )
    }

    return (
        <div className='flex items-center gap-1.5'>
            <span className='text-cyan-300' title={labels[0]}>
                ↓{fmt(received, unit)}
            </span>
            <span className='text-amber-300' title={labels[1]}>
                ↑{fmt(sent, unit)}
            </span>
        </div>
    )
}

export default function NodeTasks({
    node,
    local,
    standalone = false,
}: {
    node: NodeInfo
    local: boolean
    standalone?: boolean
}) {
    const nodeEndpoint = '/nodes/' + encodeURIComponent(node.id)
    const endpoint = nodeEndpoint + '/tasks'
    const platform = local ? desktopPlatform() : undefined
    const [snapshot, setSnapshot] = useState<MonitorTasks>()
    const [filter, setFilter] = useState('')
    const [category, setCategory] = useState<FilterCategory>('all')
    const [sortBy, setSortBy] = useState<SortKey>('cpu')
    const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc')
    const [paused, setPaused] = useState(false)
    const [refreshing, setRefreshing] = useState(false)
    const [selectedKey, setSelectedKey] = useState<string | null>(null)
    const [copiedField, setCopiedField] = useState<'exe' | 'command' | null>(null)
    const [error, setError] = useState('')
    const [actionError, setActionError] = useState('')
    const [target, setTarget] = useState<(MonitorTaskTarget & { name: string }) | null>(null)
    const [sending, setSending] = useState(false)
    const [hostSample, setHostSample] = useState<{ nodeId: string; sample: Sample }>()
    const job = snapshot?.job
    const busy = sending || job?.status === 'queued' || job?.status === 'sent'
    const quitGate = capabilityGate(snapshot?.capabilities, 'processKill')

    const effectiveRefreshMs = TASK_MANAGER_REFRESH_MS
    const windows = node.platform === 'windows'
    const ioLabel = windows ? 'Process I/O' : 'Disk I/O'
    const ioTitle = windows ? 'Combined file, network, and device I/O' : 'Disk bytes transferred since the last sample'
    const ioLabels = ['Read', 'Write'] as const
    const networkLabels = ['Received per second', 'Sent per second'] as const

    const fetchTasks = useCallback(
        async (signal?: AbortSignal) => {
            try {
                const next = local
                    ? await platform!.localTasks()
                    : await monitor<MonitorTasks>(endpoint, 'GET', undefined, signal)
                if (!signal?.aborted) {
                    setSnapshot(next)
                    setError('')
                }
            } catch (e) {
                if (!signal?.aborted)
                    setError(
                        local
                            ? 'Could not load local processes.'
                            : e instanceof Error
                              ? e.message
                              : 'Could not load processes.',
                    )
            }
        },
        [endpoint, local, platform],
    )

    const fetchHostMetrics = useCallback(
        async (signal?: AbortSignal) => {
            try {
                const sample = local
                    ? await platform!
                          .localSnapshot()
                          .then((snapshot) => (snapshot.status === 'collecting' ? snapshot.sample : undefined))
                    : await monitor<Sample>(nodeEndpoint + '/live', 'GET', undefined, signal)
                if (!signal?.aborted)
                    setHostSample(
                        sample && online(sample.at, sample.refreshIntervalMs ?? node.refreshIntervalMs)
                            ? { nodeId: node.id, sample }
                            : undefined,
                    )
            } catch {
                if (!signal?.aborted) setHostSample(undefined)
            }
        },
        [local, node.id, node.refreshIntervalMs, nodeEndpoint, platform],
    )

    useEffect(() => {
        if (paused) return
        const controller = new AbortController()
        function poll(fetchLatest: (signal: AbortSignal) => Promise<void>) {
            let timer: ReturnType<typeof setTimeout>
            async function refresh() {
                const started = Date.now()
                await fetchLatest(controller.signal)
                if (!controller.signal.aborted)
                    timer = setTimeout(refresh, Math.max(0, effectiveRefreshMs - (Date.now() - started)))
            }
            void refresh()
            return () => clearTimeout(timer)
        }
        const stopTasks = poll(fetchTasks)
        const stopHostMetrics = poll(fetchHostMetrics)
        return () => {
            controller.abort()
            stopTasks()
            stopHostMetrics()
        }
    }, [effectiveRefreshMs, fetchTasks, fetchHostMetrics, paused])

    async function manualRefresh() {
        if (refreshing) return
        setRefreshing(true)
        try {
            await Promise.all([fetchTasks(), fetchHostMetrics()])
        } finally {
            setRefreshing(false)
        }
    }

    async function forceQuit() {
        if (!target || busy || !quitGate.enabled) return
        setSending(true)
        setActionError('')
        try {
            if (local) {
                await platform!.forceQuitLocalTask(target.pid, target.started)
                setSnapshot(await platform!.localTasks())
            } else {
                await monitor(endpoint + '/force-quit', 'POST', { pid: target.pid, started: target.started })
                setSnapshot(await monitor<MonitorTasks>(endpoint))
            }
        } catch (e) {
            setActionError(e instanceof Error ? e.message : 'Could not submit the force quit request.')
        } finally {
            setSending(false)
        }
    }

    async function copyValue(field: 'exe' | 'command', value: string) {
        try {
            await navigator.clipboard.writeText(value)
            setCopiedField(field)
            setTimeout(() => setCopiedField((current) => (current === field ? null : current)), 1500)
        } catch {
            // Clipboard access may be restricted outside secure contexts.
        }
    }

    function toggleSort(column: SortKey) {
        if (sortBy === column) {
            setSortDir((prev) => (prev === 'desc' ? 'asc' : 'desc'))
        } else {
            setSortBy(column)
            setSortDir(column === 'name' || column === 'user' || column === 'status' ? 'asc' : 'desc')
        }
    }

    const allProcesses = useMemo(() => snapshot?.processes ?? [], [snapshot?.processes])

    const summary = useMemo(() => {
        let totalCpu = 0
        let totalMem = 0
        let totalMemPct = 0
        let hasMemPct = false
        let diskRead: number | undefined
        let diskWritten: number | undefined
        let running = 0
        let sleeping = 0
        let apps = 0
        let topCpu: MonitorTaskProcess | undefined
        let topMem: MonitorTaskProcess | undefined

        for (const item of allProcesses) {
            totalCpu += item.cpu
            totalMem += item.memory
            if (item.memoryPercent != null) {
                totalMemPct += item.memoryPercent
                hasMemPct = true
            }
            if (item.diskRead != null) diskRead = (diskRead ?? 0) + item.diskRead
            if (item.diskWritten != null) diskWritten = (diskWritten ?? 0) + item.diskWritten
            if (item.status === 'Running') running++
            else if (item.status === 'Sleeping' || item.status === 'Idle') sleeping++
            if (item.appName || item.canQuit) apps++
            if (!topCpu || item.cpu > topCpu.cpu) topCpu = item
            if (!topMem || item.memory > topMem.memory) topMem = item
        }

        return {
            count: allProcesses.length,
            running,
            sleeping,
            apps,
            totalCpu,
            topCpu,
            totalMem,
            totalMemPct: hasMemPct ? Math.min(100, totalMemPct) : undefined,
            maxProcessMem: topMem?.memory ?? 0,
            topMem,
            diskRead,
            diskWritten,
        }
    }, [allProcesses])

    const filteredProcesses = useMemo(() => {
        const query = filter.trim().toLowerCase()
        const list = allProcesses.filter((item) => {
            if (category === 'active' && item.cpu < 1 && item.status !== 'Running') return false
            if (category === 'apps' && !item.appName && !item.canQuit) return false
            if (category === 'memory' && item.memory < 100 * 1024 * 1024) return false
            if (category === 'io' && (item.diskRead ?? 0) === 0 && (item.diskWritten ?? 0) === 0) return false
            if (!query) return true
            return (
                item.name.toLowerCase().includes(query) ||
                (item.appName?.toLowerCase().includes(query) ?? false) ||
                String(item.pid).includes(query) ||
                (item.user?.toLowerCase().includes(query) ?? false) ||
                (item.status?.toLowerCase().includes(query) ?? false) ||
                (item.exe?.toLowerCase().includes(query) ?? false) ||
                (item.command?.toLowerCase().includes(query) ?? false)
            )
        })

        const factor = sortDir === 'asc' ? 1 : -1
        return [...list].sort((a, b) => {
            let cmp = 0
            switch (sortBy) {
                case 'name':
                    cmp = (a.appName ?? a.name).localeCompare(b.appName ?? b.name)
                    break
                case 'status':
                    cmp = (a.status ?? '').localeCompare(b.status ?? '')
                    break
                case 'user':
                    cmp = (a.user ?? '').localeCompare(b.user ?? '')
                    break
                case 'pid':
                    cmp = a.pid - b.pid
                    break
                case 'cpu':
                    cmp = a.cpu - b.cpu
                    break
                case 'memory':
                    cmp = a.memory - b.memory
                    break
                case 'gpu':
                    return compareReadings(a.gpuPercent, b.gpuPercent, factor) || a.pid - b.pid
                case 'network':
                    return (
                        compareReadings(
                            addReadings(a.networkReceivedPerSec, a.networkSentPerSec),
                            addReadings(b.networkReceivedPerSec, b.networkSentPerSec),
                            factor,
                        ) || a.pid - b.pid
                    )
                case 'disk':
                    return (
                        compareReadings(
                            addReadings(a.diskRead, a.diskWritten),
                            addReadings(b.diskRead, b.diskWritten),
                            factor,
                        ) || a.pid - b.pid
                    )
                case 'runTime':
                    cmp = (a.runTime ?? 0) - (b.runTime ?? 0)
                    break
            }
            if (cmp !== 0) return cmp * factor
            return b.cpu - a.cpu || b.memory - a.memory || a.pid - b.pid
        })
    }, [allProcesses, category, filter, sortBy, sortDir])

    const selectedItem = useMemo(
        () => (selectedKey ? (allProcesses.find((item) => processKey(item) === selectedKey) ?? null) : null),
        [allProcesses, selectedKey],
    )

    const filterPills: { id: FilterCategory; label: string; count?: number; tone: string }[] = [
        {
            id: 'all',
            label: 'All',
            count: allProcesses.length,
            tone: 'data-[active=true]:border-primary/60 data-[active=true]:bg-primary/15 data-[active=true]:text-[#ffc5a6]',
        },
        {
            id: 'active',
            label: 'Active CPU',
            tone: 'data-[active=true]:border-[#ff8248]/60 data-[active=true]:bg-[#ff8248]/15 data-[active=true]:text-[#ffab82]',
        },
        {
            id: 'apps',
            label: 'Apps',
            count: summary.apps,
            tone: 'data-[active=true]:border-violet-400/60 data-[active=true]:bg-violet-500/15 data-[active=true]:text-violet-200',
        },
        {
            id: 'memory',
            label: 'Heavy RAM',
            tone: 'data-[active=true]:border-sky-400/60 data-[active=true]:bg-sky-500/15 data-[active=true]:text-sky-200',
        },
        {
            id: 'io',
            label: ioLabel,
            tone: 'data-[active=true]:border-emerald-400/60 data-[active=true]:bg-emerald-500/15 data-[active=true]:text-emerald-200',
        },
    ]

    return (
        <section
            className={
                standalone
                    ? 'mx-auto flex min-h-[calc(100dvh-2.5rem)] max-w-[1440px] flex-col gap-3.5 rounded-xl border border-[#2d2f36] bg-[#141519]/95 p-4 shadow-2xl'
                    : 'mb-6 grid gap-3.5 rounded-xl border border-[#2d2f36] bg-[#141519]/95 p-4'
            }
            aria-label='Task Manager'
        >
            <header className='flex flex-wrap items-center justify-between gap-3 border-b border-[#25272d] pb-3.5'>
                <div className='flex min-w-0 items-center gap-3'>
                    <div className='flex size-10 shrink-0 items-center justify-center rounded-xl border border-primary/40 bg-gradient-to-br from-[#ff8248]/25 via-violet-500/15 to-[#1b1c21] text-primary shadow-sm'>
                        <LuActivity className='size-5' aria-hidden='true' />
                    </div>
                    <div className='min-w-0'>
                        <div className='flex flex-wrap items-center gap-2'>
                            <h1 className='truncate text-lg font-semibold tracking-tight text-foreground'>
                                {node.name}
                            </h1>
                            <span
                                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                                    local
                                        ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300'
                                        : 'border-sky-500/35 bg-sky-500/15 text-sky-300'
                                }`}
                            >
                                <span
                                    className={`size-1.5 rounded-full ${local ? 'bg-emerald-400' : 'bg-sky-400'}`}
                                    aria-hidden='true'
                                />
                                {local ? 'Local' : 'Remote'}
                            </span>
                            <span className='rounded-md border border-[#2d3038] bg-[#1c1d22] px-2 py-0.5 text-[11px] text-muted-foreground'>
                                Task Manager
                            </span>
                        </div>
                        <p className='mt-0.5 truncate text-xs text-muted-foreground'>
                            {[node.osVersion || node.platform, node.arch].filter(Boolean).join(' · ') ||
                                'Live process & resource monitor'}
                        </p>
                    </div>
                </div>
                <div className='flex flex-wrap items-center gap-2'>
                    <button
                        type='button'
                        className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors ${
                            paused
                                ? 'border-amber-500/40 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25'
                                : 'border-[#33353e] bg-[#1c1d22] text-[#d5d6db] hover:border-[#464954] hover:bg-[#23252c]'
                        }`}
                        onClick={() => setPaused((prev) => !prev)}
                        aria-pressed={paused}
                    >
                        {paused ? (
                            <>
                                <LuPlay className='size-3.5 text-amber-300' aria-hidden='true' />
                                <span>Resume</span>
                            </>
                        ) : (
                            <>
                                <LuPause className='size-3.5 text-emerald-400' aria-hidden='true' />
                                <span>Live · {formatRefreshInterval(effectiveRefreshMs)}</span>
                            </>
                        )}
                    </button>
                    <button
                        type='button'
                        className='inline-flex h-8 items-center gap-1.5 rounded-lg border border-[#33353e] bg-[#1c1d22] px-2.5 text-xs font-medium text-[#d5d6db] transition-colors hover:border-[#464954] hover:bg-[#23252c] disabled:opacity-50'
                        onClick={() => void manualRefresh()}
                        disabled={refreshing}
                    >
                        <LuRefreshCw className={`size-3.5 ${refreshing ? 'animate-spin' : ''}`} aria-hidden='true' />
                        <span>Refresh</span>
                    </button>
                </div>
            </header>

            <div className='grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3'>
                {snapshot?.available && (
                    <>
                        <div className='rounded-xl border border-violet-500/25 bg-gradient-to-br from-violet-500/12 via-[#1a1b20] to-[#17181c] p-3'>
                            <div className='flex items-center justify-between text-xs text-violet-200/85'>
                                <span className='inline-flex items-center gap-1.5 font-medium'>
                                    <LuLayers className='size-3.5 text-violet-400' aria-hidden='true' />
                                    Processes
                                </span>
                                <span className='font-mono text-[11px] text-muted-foreground'>top 200</span>
                            </div>
                            <div className='mt-1.5 flex items-baseline justify-between gap-2'>
                                <strong className='font-mono text-2xl font-semibold tabular-nums text-foreground'>
                                    {summary.count}
                                </strong>
                                <div className='flex items-center gap-1.5 text-[11px]'>
                                    <span className='rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-emerald-300'>
                                        {summary.running} run
                                    </span>
                                    <span className='rounded bg-sky-500/15 px-1.5 py-0.5 font-mono text-sky-300'>
                                        {summary.sleeping} sleep
                                    </span>
                                </div>
                            </div>
                        </div>

                        <div className='rounded-xl border border-[#ff8248]/25 bg-gradient-to-br from-[#ff8248]/12 via-[#1a1b20] to-[#17181c] p-3'>
                            <div className='flex items-center justify-between text-xs text-[#ffb793]'>
                                <span className='inline-flex items-center gap-1.5 font-medium'>
                                    <LuCpu className='size-3.5 text-[#ff8248]' aria-hidden='true' />
                                    CPU Load
                                </span>
                                {summary.topCpu && (
                                    <span
                                        className='max-w-32 truncate font-mono text-[11px] text-muted-foreground'
                                        title={summary.topCpu.appName ?? summary.topCpu.name}
                                    >
                                        {summary.topCpu.appName ?? summary.topCpu.name}
                                    </span>
                                )}
                            </div>
                            <div className='mt-1.5 flex items-baseline justify-between gap-2'>
                                <strong className='font-mono text-2xl font-semibold tabular-nums text-foreground'>
                                    {fmt(summary.totalCpu, '%')}
                                </strong>
                                <span className='font-mono text-[11px] text-muted-foreground'>sum across cores</span>
                            </div>
                            <div className='mt-2 h-1.5 overflow-hidden rounded-full bg-[#24262e]'>
                                <div
                                    className='h-full rounded-full bg-gradient-to-r from-amber-400 via-[#ff8248] to-rose-500 transition-[width] duration-300'
                                    style={{ width: `${Math.min(100, summary.totalCpu)}%` }}
                                />
                            </div>
                        </div>

                        <div className='rounded-xl border border-sky-500/25 bg-gradient-to-br from-sky-500/12 via-[#1a1b20] to-[#17181c] p-3'>
                            <div className='flex items-center justify-between text-xs text-sky-200'>
                                <span className='inline-flex items-center gap-1.5 font-medium'>
                                    <LuMemoryStick className='size-3.5 text-sky-400' aria-hidden='true' />
                                    Memory Footprint
                                </span>
                                {summary.topMem && (
                                    <span
                                        className='max-w-32 truncate font-mono text-[11px] text-muted-foreground'
                                        title={summary.topMem.appName ?? summary.topMem.name}
                                    >
                                        {summary.topMem.appName ?? summary.topMem.name}
                                    </span>
                                )}
                            </div>
                            <div className='mt-1.5 flex items-baseline justify-between gap-2'>
                                <strong className='font-mono text-2xl font-semibold tabular-nums text-foreground'>
                                    {fmt(summary.totalMem, 'B')}
                                </strong>
                                {summary.totalMemPct != null && (
                                    <span className='font-mono text-[11px] text-sky-300'>
                                        {summary.totalMemPct.toFixed(1)}%
                                    </span>
                                )}
                            </div>
                            <div className='mt-2 h-1.5 overflow-hidden rounded-full bg-[#24262e]'>
                                <div
                                    className='h-full rounded-full bg-gradient-to-r from-cyan-400 to-indigo-400 transition-[width] duration-300'
                                    style={{ width: `${Math.min(100, summary.totalMemPct ?? 0)}%` }}
                                />
                            </div>
                        </div>

                        <div className='rounded-xl border border-emerald-500/25 bg-gradient-to-br from-emerald-500/12 via-[#1a1b20] to-[#17181c] p-3'>
                            <div className='flex items-center justify-between text-xs text-emerald-200'>
                                <span className='inline-flex items-center gap-1.5 font-medium'>
                                    <LuHardDrive className='size-3.5 text-emerald-400' aria-hidden='true' />
                                    {ioLabel}
                                </span>
                                <span className='font-mono text-[11px] text-muted-foreground'>per tick</span>
                            </div>
                            <div className='mt-2 grid grid-cols-2 gap-2 font-mono text-xs tabular-nums'>
                                <div className='rounded-lg border border-cyan-500/25 bg-cyan-500/10 px-2 py-1'>
                                    <span className='inline-flex items-center gap-1 text-[10px] text-cyan-300'>
                                        <LuArrowDown className='size-3' aria-hidden='true' />
                                        READ
                                    </span>
                                    <div className='mt-0.5 font-semibold text-foreground'>
                                        {fmt(summary.diskRead, 'B')}
                                    </div>
                                </div>
                                <div className='rounded-lg border border-amber-500/25 bg-amber-500/10 px-2 py-1'>
                                    <span className='inline-flex items-center gap-1 text-[10px] text-amber-300'>
                                        <LuArrowUp className='size-3' aria-hidden='true' />
                                        WRITE
                                    </span>
                                    <div className='mt-0.5 font-semibold text-foreground'>
                                        {fmt(summary.diskWritten, 'B')}
                                    </div>
                                </div>
                            </div>
                        </div>
                    </>
                )}
                <TaskManagerHostMetrics metrics={hostSample?.nodeId === node.id ? hostSample.sample.metrics : []} />
            </div>

            {snapshot?.available && (
                <div className='flex flex-wrap items-center justify-between gap-2.5'>
                    <div className='relative flex min-w-[230px] flex-1 items-center rounded-lg border border-[#32343c] bg-[#111215] focus-within:border-primary/60 sm:max-w-sm'>
                        <LuSearch
                            className='pointer-events-none ml-3 size-3.5 shrink-0 text-muted-foreground'
                            aria-hidden='true'
                        />
                        <input
                            type='search'
                            aria-label='Filter processes'
                            placeholder='Filter name, app, PID, user, path…'
                            value={filter}
                            onChange={(event) => setFilter(event.target.value)}
                            className='min-w-0 flex-1 bg-transparent px-2.5 py-1.5 text-xs text-foreground outline-none placeholder:text-muted-foreground/70'
                        />
                        {filter && (
                            <button
                                type='button'
                                aria-label='Clear filter'
                                className='mr-1.5 rounded p-1 text-muted-foreground hover:text-foreground'
                                onClick={() => setFilter('')}
                            >
                                <LuX className='size-3' aria-hidden='true' />
                            </button>
                        )}
                    </div>
                    <div className='flex flex-wrap items-center gap-1.5' role='group' aria-label='Process filters'>
                        {filterPills.map((pill) => (
                            <button
                                key={pill.id}
                                type='button'
                                data-active={category === pill.id}
                                aria-pressed={category === pill.id}
                                onClick={() => setCategory(pill.id)}
                                className={`inline-flex items-center gap-1.5 rounded-full border border-[#32343c] bg-[#1a1b20] px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:border-[#464954] hover:text-foreground ${pill.tone}`}
                            >
                                <span>{pill.label}</span>
                                {pill.count != null && (
                                    <span className='font-mono text-[10px] opacity-80'>{pill.count}</span>
                                )}
                            </button>
                        ))}
                    </div>
                </div>
            )}

            {error && (
                <p
                    role='alert'
                    className='rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-300'
                >
                    {error}
                </p>
            )}
            {actionError && (
                <p
                    role='alert'
                    className='rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-300'
                >
                    {actionError}
                </p>
            )}
            {job && (
                <p
                    role='status'
                    className='inline-flex items-center gap-2 rounded-lg border border-[#343640] bg-[#1a1b20] px-3 py-2 text-xs text-foreground'
                >
                    <LuShieldAlert className='size-3.5 shrink-0 text-amber-300' aria-hidden='true' />
                    <span>
                        <strong>{job.name}</strong> (PID {job.pid}) · {jobMessages[job.status]}
                    </span>
                </p>
            )}
            {!snapshot && !error && (
                <p role='status' className='py-6 text-center text-sm text-muted-foreground'>
                    Loading processes…
                </p>
            )}
            {snapshot && !snapshot.available && (
                <p className='rounded-lg border border-[#2d2f36] bg-[#18191e] p-4 text-sm text-muted-foreground'>
                    {local ? (
                        'Process readings are available while the local collector is running.'
                    ) : (
                        <>
                            Bring this node online and enable Task Manager on the host. Use Desktop Settings or start
                            the CLI with <code>--allow-task-management</code>.
                        </>
                    )}
                </p>
            )}

            {snapshot?.available && (
                <div
                    className={`overflow-auto rounded-lg border border-[#282a31] bg-[#111215] ${standalone ? 'flex-1 min-h-[260px]' : 'max-h-[460px]'}`}
                    tabIndex={0}
                    role='region'
                    aria-label='Process list'
                >
                    <table className='w-full min-w-[1240px] table-fixed border-collapse text-left text-xs'>
                        <caption className='sr-only'>Up to 200 processes, ordered by resource usage</caption>
                        <colgroup>
                            <col />
                            <col className='w-[96px]' />
                            <col className='w-[96px]' />
                            <col className='w-[74px]' />
                            <col className='w-[116px]' />
                            <col className='w-[144px]' />
                            <col className='w-[78px]' />
                            <col className='w-[170px]' />
                            <col className='w-[132px]' />
                            <col className='w-[92px]' />
                            <col className='w-[98px]' />
                        </colgroup>
                        <thead className='sticky top-0 z-10 border-b border-[#282a31] bg-[#17181d]/95 text-[11px] font-medium uppercase tracking-wider text-muted-foreground backdrop-blur'>
                            <tr>
                                {(
                                    [
                                        ['name', 'App / Process'],
                                        ['status', 'Status'],
                                        ['user', 'User'],
                                        ['pid', 'PID'],
                                        ['cpu', 'CPU'],
                                        ['memory', 'Memory'],
                                        ['gpu', 'GPU', 'Process GPU utilization where reported by the graphics driver'],
                                        [
                                            'network',
                                            node.platform === 'linux' ? 'Network (TCP)' : 'Network',
                                            'Per-process receive and send rates',
                                        ],
                                        ['disk', ioLabel, ioTitle],
                                        ['runTime', 'Uptime'],
                                    ] as const
                                ).map(([key, label, title]) => (
                                    <th
                                        key={key}
                                        scope='col'
                                        className='whitespace-nowrap px-3 py-2.5'
                                        aria-sort={
                                            sortBy === key
                                                ? sortDir === 'asc'
                                                    ? 'ascending'
                                                    : 'descending'
                                                : undefined
                                        }
                                    >
                                        <button
                                            type='button'
                                            className='inline-flex items-center gap-1 transition-colors hover:text-foreground'
                                            title={title}
                                            onClick={() => toggleSort(key)}
                                        >
                                            <span>{label}</span>
                                            <LuArrowUpDown
                                                className={`size-3 ${sortBy === key ? 'text-primary' : 'opacity-45'}`}
                                                aria-hidden='true'
                                            />
                                        </button>
                                    </th>
                                ))}
                                <th scope='col' className='px-3 py-2.5 text-right'>
                                    <span className='sr-only'>Actions</span>
                                </th>
                            </tr>
                        </thead>
                        <tbody>
                            {filteredProcesses.map((item) => {
                                const key = processKey(item)
                                const isSelected = selectedKey === key
                                const displayName = item.appName ?? item.name
                                const subtitle =
                                    item.appName && item.appName.toLowerCase() !== item.name.toLowerCase()
                                        ? item.name
                                        : item.exe || item.command
                                const cpuHeat = cpuHeatColor(item.cpu)
                                const memShare =
                                    item.memoryPercent ??
                                    (summary.maxProcessMem > 0 ? (item.memory / summary.maxProcessMem) * 100 : 0)
                                const tone = hashTone(displayName)
                                const Icon = item.appName || item.canQuit ? LuAppWindow : LuCpu

                                return (
                                    <tr
                                        key={key}
                                        onClick={() => setSelectedKey((prev) => (prev === key ? null : key))}
                                        className={`cursor-pointer border-t border-[#1f2128] transition-colors ${
                                            isSelected ? 'bg-primary/10' : 'hover:bg-[#191b21]'
                                        }`}
                                    >
                                        <th scope='row' className='overflow-hidden px-3 py-2 font-normal'>
                                            <div className='flex min-w-0 items-center gap-2.5'>
                                                <span
                                                    className={`inline-flex size-7 shrink-0 items-center justify-center rounded-lg border ${tone}`}
                                                    aria-hidden='true'
                                                >
                                                    <Icon className='size-3.5' />
                                                </span>
                                                <div className='min-w-0 flex-1 overflow-hidden'>
                                                    <div
                                                        className='truncate font-medium text-foreground'
                                                        title={displayName}
                                                    >
                                                        {displayName}
                                                    </div>
                                                    {subtitle && (
                                                        <div
                                                            className='truncate font-mono text-[10px] text-muted-foreground'
                                                            title={subtitle}
                                                        >
                                                            {subtitle}
                                                        </div>
                                                    )}
                                                </div>
                                            </div>
                                        </th>
                                        <td className='whitespace-nowrap px-3 py-2'>
                                            {item.status ? (
                                                <span
                                                    className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                                                        statusStyles[item.status] ??
                                                        'border-[#343640] bg-[#1e2026] text-muted-foreground'
                                                    }`}
                                                >
                                                    {item.status}
                                                </span>
                                            ) : (
                                                <span className='text-muted-foreground'>—</span>
                                            )}
                                        </td>
                                        <td className='max-w-28 truncate px-3 py-2 font-mono text-[11px]'>
                                            {item.user ? (
                                                <span
                                                    className={
                                                        item.user === 'root' || item.user === 'SYSTEM'
                                                            ? 'text-amber-300'
                                                            : 'text-slate-300'
                                                    }
                                                    title={item.user}
                                                >
                                                    {item.user}
                                                </span>
                                            ) : (
                                                <span className='text-muted-foreground'>—</span>
                                            )}
                                        </td>
                                        <td className='whitespace-nowrap px-3 py-2 font-mono tabular-nums text-muted-foreground'>
                                            {item.pid}
                                        </td>
                                        <td className='min-w-28 px-3 py-2'>
                                            <div className='flex items-center justify-between gap-2 font-mono tabular-nums'>
                                                <span className={`font-medium ${cpuHeat.text}`}>
                                                    {fmt(item.cpu, '%')}
                                                </span>
                                            </div>
                                            <div className='mt-1 h-1 w-24 overflow-hidden rounded-full bg-[#22242c]'>
                                                <div
                                                    className={`h-full rounded-full ${cpuHeat.bar}`}
                                                    style={{ width: `${Math.min(100, Math.max(0, item.cpu))}%` }}
                                                />
                                            </div>
                                        </td>
                                        <td className='min-w-32 px-3 py-2'>
                                            <div className='flex items-baseline justify-between gap-1.5 font-mono tabular-nums'>
                                                <span className='text-foreground'>{fmt(item.memory, 'B')}</span>
                                                {item.memoryPercent != null && (
                                                    <span className='text-[10px] text-sky-300'>
                                                        {item.memoryPercent.toFixed(1)}%
                                                    </span>
                                                )}
                                            </div>
                                            <div className='mt-1 h-1 w-24 overflow-hidden rounded-full bg-[#22242c]'>
                                                <div
                                                    className='h-full rounded-full bg-gradient-to-r from-sky-500 to-indigo-400'
                                                    style={{ width: `${Math.min(100, Math.max(2, memShare))}%` }}
                                                />
                                            </div>
                                        </td>
                                        <td className='whitespace-nowrap px-3 py-2 font-mono text-[11px] tabular-nums'>
                                            <span title={item.gpuPercent == null ? 'Unavailable' : undefined}>
                                                {fmt(item.gpuPercent, '%')}
                                            </span>
                                        </td>
                                        <td className='whitespace-nowrap px-3 py-2 font-mono text-[11px] tabular-nums'>
                                            <ProcessTransfer
                                                received={item.networkReceivedPerSec}
                                                sent={item.networkSentPerSec}
                                                labels={networkLabels}
                                                unit='B/s'
                                            />
                                        </td>
                                        <td className='whitespace-nowrap px-3 py-2 font-mono text-[11px] tabular-nums'>
                                            <ProcessTransfer
                                                received={item.diskRead}
                                                sent={item.diskWritten}
                                                labels={ioLabels}
                                                unit='B'
                                            />
                                        </td>
                                        <td className='whitespace-nowrap px-3 py-2 font-mono text-[11px] tabular-nums text-muted-foreground'>
                                            <span className='inline-flex items-center gap-1'>
                                                <LuClock3 className='size-3 opacity-60' aria-hidden='true' />
                                                {formatRunTime(item.runTime)}
                                            </span>
                                        </td>
                                        <td
                                            className='whitespace-nowrap px-3 py-2 text-right'
                                            onClick={(event) => event.stopPropagation()}
                                        >
                                            {item.canQuit && quitGate.visible && (
                                                <Button
                                                    type='button'
                                                    variant='outline'
                                                    size='sm'
                                                    disabled={Boolean(busy || error || !quitGate.enabled)}
                                                    title={quitGate.reason}
                                                    className='h-7 border-rose-500/35 bg-rose-500/10 px-2.5 text-[11px] text-rose-300 hover:border-rose-400/60 hover:bg-rose-500/20 hover:text-rose-200'
                                                    onClick={() =>
                                                        setTarget({
                                                            pid: item.pid,
                                                            started: item.started,
                                                            name: item.appName ?? item.name,
                                                        })
                                                    }
                                                >
                                                    Force quit
                                                    <span className='sr-only'>
                                                        {' '}
                                                        {item.name}, PID {item.pid}
                                                    </span>
                                                </Button>
                                            )}
                                        </td>
                                    </tr>
                                )
                            })}
                            {!filteredProcesses.length && (
                                <tr>
                                    <td colSpan={11} className='px-4 py-8 text-center text-muted-foreground'>
                                        No matching processes.
                                    </td>
                                </tr>
                            )}
                        </tbody>
                    </table>
                </div>
            )}

            {selectedItem && (
                <aside
                    className='rounded-xl border border-[#30333d] bg-[#181a20] p-3.5 text-xs'
                    aria-label='Selected process details'
                >
                    <div className='flex flex-wrap items-center justify-between gap-2 border-b border-[#272932] pb-2.5'>
                        <div className='flex min-w-0 items-center gap-2'>
                            <LuTerminal className='size-4 shrink-0 text-primary' aria-hidden='true' />
                            <strong className='truncate text-sm font-semibold text-foreground'>
                                {selectedItem.appName ?? selectedItem.name}
                            </strong>
                            {selectedItem.appName && selectedItem.appName !== selectedItem.name && (
                                <span className='rounded bg-[#24262e] px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground'>
                                    {selectedItem.name}
                                </span>
                            )}
                            <span className='rounded bg-[#24262e] px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground'>
                                PID {selectedItem.pid}
                            </span>
                            {selectedItem.parentPid != null && (
                                <span className='rounded bg-[#24262e] px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground'>
                                    PPID {selectedItem.parentPid}
                                </span>
                            )}
                        </div>
                        <div className='flex items-center gap-2'>
                            {selectedItem.canQuit && quitGate.visible && (
                                <Button
                                    type='button'
                                    variant='outline'
                                    size='sm'
                                    disabled={Boolean(busy || error || !quitGate.enabled)}
                                    title={quitGate.reason}
                                    className='h-7 border-rose-500/35 bg-rose-500/10 px-2.5 text-[11px] text-rose-300 hover:border-rose-400/60 hover:bg-rose-500/20'
                                    onClick={() =>
                                        setTarget({
                                            pid: selectedItem.pid,
                                            started: selectedItem.started,
                                            name: selectedItem.appName ?? selectedItem.name,
                                        })
                                    }
                                >
                                    Force quit
                                </Button>
                            )}
                            <button
                                type='button'
                                aria-label='Close process details'
                                className='rounded-md p-1 text-muted-foreground transition-colors hover:bg-[#252730] hover:text-foreground'
                                onClick={() => setSelectedKey(null)}
                            >
                                <LuX className='size-4' aria-hidden='true' />
                            </button>
                        </div>
                    </div>

                    <div className='mt-3 grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4'>
                        <div className='rounded-lg border border-[#272932] bg-[#121317] p-2.5'>
                            <div className='text-[11px] text-muted-foreground'>Owner & State</div>
                            <div className='mt-1 font-mono text-foreground'>
                                {selectedItem.user || 'Unknown'} · {selectedItem.status || 'Unknown'}
                            </div>
                        </div>
                        <div className='rounded-lg border border-[#272932] bg-[#121317] p-2.5'>
                            <div className='text-[11px] text-muted-foreground'>CPU & Uptime</div>
                            <div className='mt-1 font-mono text-foreground'>
                                {fmt(selectedItem.cpu, '%')} · {formatRunTime(selectedItem.runTime)}
                            </div>
                        </div>
                        <div className='rounded-lg border border-[#272932] bg-[#121317] p-2.5'>
                            <div className='text-[11px] text-muted-foreground'>Memory (RSS / Virtual)</div>
                            <div className='mt-1 font-mono text-foreground'>
                                {fmt(selectedItem.memory, 'B')} / {fmt(selectedItem.virtualMemory, 'B')}
                            </div>
                        </div>
                        <div className='rounded-lg border border-[#272932] bg-[#121317] p-2.5'>
                            <div className='text-[11px] text-muted-foreground'>Total {ioLabel}</div>
                            <div className='mt-1 font-mono text-foreground'>
                                <ProcessTransfer
                                    received={selectedItem.totalDiskRead}
                                    sent={selectedItem.totalDiskWritten}
                                    labels={ioLabels}
                                    unit='B'
                                />
                            </div>
                        </div>
                    </div>

                    {(selectedItem.exe || selectedItem.command) && (
                        <div className='mt-2.5 grid gap-2'>
                            {selectedItem.exe && (
                                <div className='flex items-center justify-between gap-2 rounded-lg border border-[#272932] bg-[#121317] px-2.5 py-1.5'>
                                    <div className='min-w-0'>
                                        <span className='mr-2 text-[10px] uppercase tracking-wider text-muted-foreground'>
                                            Executable
                                        </span>
                                        <code className='break-all font-mono text-[11px] text-slate-200'>
                                            {selectedItem.exe}
                                        </code>
                                    </div>
                                    <button
                                        type='button'
                                        className='shrink-0 rounded p-1 text-muted-foreground hover:bg-[#23252d] hover:text-foreground'
                                        aria-label='Copy executable path'
                                        onClick={() => void copyValue('exe', selectedItem.exe!)}
                                    >
                                        {copiedField === 'exe' ? (
                                            <LuCheck className='size-3.5 text-emerald-400' aria-hidden='true' />
                                        ) : (
                                            <LuCopy className='size-3.5' aria-hidden='true' />
                                        )}
                                    </button>
                                </div>
                            )}
                            {selectedItem.command && (
                                <div className='flex items-center justify-between gap-2 rounded-lg border border-[#272932] bg-[#121317] px-2.5 py-1.5'>
                                    <div className='min-w-0'>
                                        <span className='mr-2 text-[10px] uppercase tracking-wider text-muted-foreground'>
                                            Command
                                        </span>
                                        <code className='break-all font-mono text-[11px] text-slate-300'>
                                            {selectedItem.command}
                                        </code>
                                    </div>
                                    <button
                                        type='button'
                                        className='shrink-0 rounded p-1 text-muted-foreground hover:bg-[#23252d] hover:text-foreground'
                                        aria-label='Copy command line'
                                        onClick={() => void copyValue('command', selectedItem.command!)}
                                    >
                                        {copiedField === 'command' ? (
                                            <LuCheck className='size-3.5 text-emerald-400' aria-hidden='true' />
                                        ) : (
                                            <LuCopy className='size-3.5' aria-hidden='true' />
                                        )}
                                    </button>
                                </div>
                            )}
                        </div>
                    )}
                </aside>
            )}

            <AlertDialog
                open={target !== null}
                onOpenChange={(open) => {
                    if (!open) setTarget(null)
                }}
            >
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Force quit {target?.name}?</AlertDialogTitle>
                        <AlertDialogDescription>
                            This will stop PID {target?.pid} on {node.name} immediately. Unsaved work may be lost.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <AlertDialogAction
                            variant='destructive'
                            disabled={Boolean(busy || error || !snapshot?.available || !quitGate.enabled)}
                            onClick={() => void forceQuit()}
                        >
                            Force quit
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </section>
    )
}
