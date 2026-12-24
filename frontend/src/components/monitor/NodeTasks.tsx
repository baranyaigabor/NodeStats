'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
    LuActivity,
    LuArrowDown,
    LuArrowUp,
    LuCpu,
    LuHardDrive,
    LuLayers,
    LuMemoryStick,
    LuPause,
    LuPlay,
    LuRefreshCw,
    LuSearch,
    LuShieldAlert,
    LuX,
} from 'react-icons/lu'
import {
    capabilityGate,
    formatRefreshInterval,
    type MonitorProcessActionKind,
    type MonitorProcessActionScope,
    type MonitorProcessPriority,
    type MonitorTasks,
} from '@fullstack-starter/shared'
import { Button } from '@/components/ui/button'
import { desktopPlatform } from '@/lib/native/desktop'
import { useSession } from '@/lib/use-session'
import { fmt, monitor, online, type NodeInfo, type Sample } from './data'
import TaskManagerHostMetrics from './TaskManagerHostMetrics'
import TaskActionDialogs from './tasks/TaskActionDialogs'
import TaskDetailsPanel from './tasks/TaskDetailsPanel'
import { ProcessRuleEditor } from './processes/ProcessRuleEditor'
import {
    countInstances,
    draftForNewRule,
    watchedNameOf,
    type ProcessRuleDraft,
    type ProcessSeed,
} from './processes/process-rule-model'
import TaskTable from './tasks/TaskTable'
import TaskHistoryTab from './tasks/TaskHistoryTab'
import TaskStartupTab from './tasks/TaskStartupTab'
import {
    TASK_MANAGER_REFRESH_MS,
    buildFilterPills,
    collectDescendantTargets,
    formatProcessActionJobMessage,
    getElevatedAgentHint,
    getSearchPlaceholder,
    getTaskPlatformMeta,
    isUnixPlatform,
    resolveSelectedProcess,
    resolveTaskTotals,
    shouldConfirmProcessAction,
    summarizeProcesses,
    toggleSelectedKey,
    toggleSortState,
    type CopiedField,
    type FilterCategory,
    type MonitorTasksSnapshot,
    type PendingTaskAction,
    type SortDir,
    type SortKey,
    type TaskTarget,
} from './tasks/task-model'
import {
    clearLiveHistory,
    createLiveHistory,
    getProcessLiveSamples,
    recordLiveSamples,
    type ProcessHistorySample,
    type ProcessLiveHistory,
} from './tasks/task-live-history'
import { buildTaskTableRows, readTaskViewMode, writeTaskViewMode, type TaskViewMode } from './tasks/task-tree'

const VIEW_MODES: readonly { id: TaskViewMode; label: string }[] = [
    { id: 'list', label: 'List' },
    { id: 'apps', label: 'Apps' },
    { id: 'tree', label: 'Tree' },
]

export default function NodeTasks({
    node,
    local,
    standalone = false,
    initialTab = 'processes',
    initialHistoryAt,
}: {
    node: NodeInfo
    local: boolean
    standalone?: boolean
    initialTab?: 'processes' | 'startup' | 'history'
    initialHistoryAt?: string
}) {
    const nodeEndpoint = '/nodes/' + encodeURIComponent(node.id)
    const endpoint = nodeEndpoint + '/tasks'
    const platform = local ? desktopPlatform() : undefined
    const [snapshot, setSnapshot] = useState<MonitorTasksSnapshot>()
    const [filter, setFilter] = useState('')
    const [category, setCategory] = useState<FilterCategory>('all')
    const [sortBy, setSortBy] = useState<SortKey>('cpu')
    const [sortDir, setSortDir] = useState<SortDir>('desc')
    const [paused, setPaused] = useState(false)
    const [refreshing, setRefreshing] = useState(false)
    const [selectedKey, setSelectedKey] = useState<string | null>(null)
    const [copiedField, setCopiedField] = useState<CopiedField | null>(null)
    const [error, setError] = useState('')
    const [actionError, setActionError] = useState('')
    const [target, setTarget] = useState<PendingTaskAction | null>(null)
    const [sending, setSending] = useState(false)
    const [hostSample, setHostSample] = useState<{ nodeId: string; sample: Sample }>()
    const [viewMode, setViewMode] = useState<TaskViewMode>('list')
    const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set())
    const [selectedSamples, setSelectedSamples] = useState<ProcessHistorySample[]>([])
    const liveHistoryRef = useRef<ProcessLiveHistory | null>(null)
    const historyNodeIdRef = useRef<string>(node.id)
    const [activeTab, setActiveTab] = useState<'processes' | 'history' | 'startup'>(initialTab)
    useEffect(() => {
        if (initialTab) setActiveTab(initialTab)
    }, [initialTab, initialHistoryAt])
    const job = snapshot?.job
    const busy = sending || job?.status === 'queued' || job?.status === 'sent'
    const quitGate = capabilityGate(snapshot?.capabilities, 'processKill')
    const processActionSupported = local
        ? Boolean(platform?.localProcessAction)
        : Boolean(snapshot?.processActionSupported)
    const processDetailsSupported = local
        ? Boolean(platform?.localProcessDetails)
        : Boolean(snapshot?.processDetailsSupported)
    const showFileSupported = Boolean(local && platform?.showLocalProcessFile)
    const elevatedHint = getElevatedAgentHint(snapshot?.capabilities)
    const actionDisabled = Boolean(busy || error || !quitGate.enabled)

    const effectiveRefreshMs = TASK_MANAGER_REFRESH_MS
    const platformMeta = getTaskPlatformMeta(node.platform)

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

    async function executeAction(pending: PendingTaskAction) {
        if (busy || !quitGate.enabled) return
        setSending(true)
        setActionError('')
        try {
            const useLegacy = !processActionSupported && pending.action === 'forceQuit' && pending.scope === 'process'
            if (local) {
                if (!useLegacy && platform?.localProcessAction) {
                    await platform.localProcessAction({
                        pid: pending.target.pid,
                        started: pending.target.started,
                        action: pending.action,
                        scope: pending.scope,
                        ...(pending.priority ? { priority: pending.priority } : {}),
                    })
                } else {
                    await platform!.forceQuitLocalTask(pending.target.pid, pending.target.started)
                }
                setSnapshot(await platform!.localTasks())
            } else {
                if (!useLegacy) {
                    await monitor(endpoint + '/action', 'POST', {
                        pid: pending.target.pid,
                        started: pending.target.started,
                        action: pending.action,
                        scope: pending.scope,
                        ...(pending.priority ? { priority: pending.priority } : {}),
                    })
                } else {
                    await monitor(endpoint + '/force-quit', 'POST', {
                        pid: pending.target.pid,
                        started: pending.target.started,
                    })
                }
                setSnapshot(await monitor<MonitorTasks>(endpoint))
            }
            setTarget(null)
        } catch (e) {
            setActionError(e instanceof Error ? e.message : 'Could not submit the process action request.')
        } finally {
            setSending(false)
        }
    }

    function requestAction(
        actionTarget: TaskTarget,
        action: MonitorProcessActionKind,
        scope: MonitorProcessActionScope,
        priority?: MonitorProcessPriority,
    ) {
        if (busy || !quitGate.enabled) return
        const pending: PendingTaskAction = {
            target: actionTarget,
            action,
            scope,
            ...(priority ? { priority } : {}),
            ...(scope === 'tree' ? { descendants: collectDescendantTargets(allProcesses, actionTarget) } : {}),
            ...(action === 'setPriority' && isUnixPlatform(node.platform) ? { isUnixLowerPriorityWarning: true } : {}),
        }
        if (shouldConfirmProcessAction(action, scope, node.platform)) {
            setTarget(pending)
        } else {
            void executeAction(pending)
        }
    }

    async function showFile(pid: number, started: string) {
        if (!local || !platform?.showLocalProcessFile) return
        setActionError('')
        try {
            const result = await platform.showLocalProcessFile(pid, started)
            if (!result.ok && result.reason) setActionError(result.reason)
        } catch (e) {
            setActionError(e instanceof Error ? e.message : 'Could not reveal the executable file.')
        }
    }

    async function copyValue(field: CopiedField, value: string) {
        try {
            await navigator.clipboard.writeText(value)
            setCopiedField(field)
            setTimeout(() => setCopiedField((current) => (current === field ? null : current)), 1500)
        } catch {
            // Clipboard access may be restricted outside secure contexts.
        }
    }

    function toggleSort(column: SortKey) {
        const next = toggleSortState(sortBy, sortDir, column)
        setSortBy(next.sortBy)
        setSortDir(next.sortDir)
    }

    useEffect(() => {
        setViewMode(readTaskViewMode(node.id))
        setExpandedKeys(new Set())
        setSelectedKey(null)
    }, [node.id])

    useEffect(() => {
        if (!liveHistoryRef.current) liveHistoryRef.current = createLiveHistory()
        if (historyNodeIdRef.current !== node.id) {
            clearLiveHistory(liveHistoryRef.current)
            historyNodeIdRef.current = node.id
        }
        if (snapshot?.available) {
            recordLiveSamples(liveHistoryRef.current, snapshot.processes, Date.now())
        }
        setSelectedSamples(getProcessLiveSamples(liveHistoryRef.current, selectedKey))
    }, [node.id, selectedKey, snapshot])

    function changeViewMode(nextMode: TaskViewMode) {
        setViewMode(nextMode)
        writeTaskViewMode(node.id, nextMode)
    }

    const handleToggleExpand = useCallback((key: string) => {
        setExpandedKeys((prev) => {
            const next = new Set(prev)
            if (next.has(key)) next.delete(key)
            else next.add(key)
            return next
        })
    }, [])

    const handleSetExpanded = useCallback((key: string, expanded: boolean) => {
        setExpandedKeys((prev) => {
            if (expanded === prev.has(key)) return prev
            const next = new Set(prev)
            if (expanded) next.add(key)
            else next.delete(key)
            return next
        })
    }, [])

    const allProcesses = useMemo(() => snapshot?.processes ?? [], [snapshot?.processes])
    const summary = useMemo(() => summarizeProcesses(allProcesses), [allProcesses])
    const totals = useMemo(() => resolveTaskTotals(snapshot, summary), [snapshot, summary])
    const tableRows = useMemo(
        () =>
            buildTaskTableRows({
                processes: allProcesses,
                viewMode,
                filter,
                category,
                includeDetails: local,
                sortBy,
                sortDir,
                expandedKeys,
            }),
        [allProcesses, category, expandedKeys, filter, local, sortBy, sortDir, viewMode],
    )
    const selectedItem = useMemo(() => resolveSelectedProcess(allProcesses, selectedKey), [allProcesses, selectedKey])
    const signedIn = Boolean(useSession().data?.user.id)
    const [alertEditor, setAlertEditor] = useState<{
        key: string | null
        draft: ProcessRuleDraft
        current: ProcessSeed
    } | null>(null)
    const openAlertEditor = () => {
        if (!selectedItem) return
        const current: ProcessSeed = {
            nodeId: node.id,
            name: selectedItem.name,
            appName: selectedItem.appName,
            cpu: selectedItem.cpu,
            memory: selectedItem.memory,
            instances: countInstances(allProcesses, watchedNameOf(selectedItem)),
        }
        setAlertEditor({ key: selectedKey, draft: draftForNewRule(current), current })
    }
    const filterPills = buildFilterPills(totals.count, summary.apps, platformMeta.ioLabel)
    const searchPlaceholder = getSearchPlaceholder(local)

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

            <nav className='flex items-center gap-1 border-b border-[#25272d] pb-2.5' aria-label='Task Manager tabs'>
                {(
                    [
                        ['processes', 'Processes'],
                        ['history', 'History'],
                        ['startup', 'Startup'],
                    ] as const
                ).map(([tab, label]) => (
                    <button
                        key={tab}
                        type='button'
                        aria-current={activeTab === tab ? 'page' : undefined}
                        onClick={() => setActiveTab(tab)}
                        className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                            activeTab === tab
                                ? 'border-primary/50 bg-primary/15 text-foreground'
                                : 'border-transparent text-muted-foreground hover:border-[#32343c] hover:bg-[#1c1d22] hover:text-foreground'
                        }`}
                    >
                        {label}
                    </button>
                ))}
            </nav>

            {activeTab === 'history' ? (
                <TaskHistoryTab node={node} local={local} initialAt={initialHistoryAt} />
            ) : activeTab === 'startup' ? (
                <TaskStartupTab node={node} local={local} remoteCapabilities={snapshot?.capabilities} />
            ) : (
                <>
                    <div className='grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3'>
                        {snapshot?.available && (
                            <>
                                <div className='rounded-xl border border-violet-500/25 bg-gradient-to-br from-violet-500/12 via-[#1a1b20] to-[#17181c] p-3'>
                                    <div className='flex items-center justify-between text-xs text-violet-200/85'>
                                        <span className='inline-flex items-center gap-1.5 font-medium'>
                                            <LuLayers className='size-3.5 text-violet-400' aria-hidden='true' />
                                            Processes
                                        </span>
                                        {totals.truncated && (
                                            <span className='rounded border border-amber-500/35 bg-amber-500/10 px-1.5 py-px font-mono text-[10px] text-amber-200'>
                                                Showing {totals.shownCount} of {totals.count}
                                            </span>
                                        )}
                                    </div>
                                    <div className='mt-1.5 flex items-baseline justify-between gap-2'>
                                        <strong className='font-mono text-2xl font-semibold tabular-nums text-foreground'>
                                            {totals.count}
                                        </strong>
                                        <div className='flex items-center gap-1.5 text-[11px]'>
                                            <span className='rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-emerald-300'>
                                                {totals.running} run
                                            </span>
                                            <span className='rounded bg-sky-500/15 px-1.5 py-0.5 font-mono text-sky-300'>
                                                {totals.sleeping} sleep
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
                                            {fmt(totals.cpu, '%')}
                                        </strong>
                                        <span className='font-mono text-[11px] text-muted-foreground'>
                                            sum across cores
                                        </span>
                                    </div>
                                    <div className='mt-2 h-1.5 overflow-hidden rounded-full bg-[#24262e]'>
                                        <div
                                            className='h-full rounded-full bg-gradient-to-r from-amber-400 via-[#ff8248] to-rose-500 transition-[width] duration-300'
                                            style={{ width: `${Math.min(100, totals.cpu)}%` }}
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
                                            {fmt(totals.memory, 'B')}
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
                                            {platformMeta.ioLabel}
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
                        <TaskManagerHostMetrics
                            metrics={hostSample?.nodeId === node.id ? hostSample.sample.metrics : []}
                        />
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
                                    placeholder={searchPlaceholder}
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
                            <div className='flex flex-wrap items-center gap-2'>
                                <div
                                    className='inline-flex items-center rounded-lg border border-[#32343c] bg-[#111215] p-0.5'
                                    role='group'
                                    aria-label='Process view mode'
                                >
                                    {VIEW_MODES.map((mode) => (
                                        <button
                                            key={mode.id}
                                            type='button'
                                            data-active={viewMode === mode.id}
                                            aria-pressed={viewMode === mode.id}
                                            onClick={() => changeViewMode(mode.id)}
                                            className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                                                viewMode === mode.id
                                                    ? 'bg-primary/20 text-[#ffc5a6]'
                                                    : 'text-muted-foreground hover:text-foreground'
                                            }`}
                                        >
                                            {mode.label}
                                        </button>
                                    ))}
                                </div>
                                <div
                                    className='flex flex-wrap items-center gap-1.5'
                                    role='group'
                                    aria-label='Process filters'
                                >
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
                    {elevatedHint && (
                        <p
                            role='status'
                            className='flex items-start gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-200'
                        >
                            <LuShieldAlert className='mt-0.5 size-3.5 shrink-0 text-amber-300' aria-hidden='true' />
                            <span>{elevatedHint}</span>
                        </p>
                    )}
                    {job && (
                        <div
                            role='status'
                            className='flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#343640] bg-[#1a1b20] px-3 py-2 text-xs text-foreground'
                        >
                            <span className='inline-flex items-center gap-2'>
                                <LuShieldAlert className='size-3.5 shrink-0 text-amber-300' aria-hidden='true' />
                                <span>
                                    <strong>{job.name}</strong> (PID {job.pid}) · {formatProcessActionJobMessage(job)}
                                </span>
                            </span>
                            {job.status === 'stillRunning' && job.started && quitGate.visible && (
                                <Button
                                    type='button'
                                    variant='outline'
                                    size='sm'
                                    disabled={actionDisabled}
                                    onClick={() =>
                                        requestAction(
                                            { pid: job.pid, started: job.started!, name: job.name },
                                            'forceQuit',
                                            job.scope ?? 'process',
                                        )
                                    }
                                    className='h-6 border-rose-500/40 bg-rose-500/15 px-2 text-[11px] text-rose-300 hover:bg-rose-500/25'
                                >
                                    Force quit
                                </Button>
                            )}
                        </div>
                    )}
                    {!snapshot && !error && (
                        <p role='status' className='py-6 text-center text-sm text-muted-foreground'>
                            Loading processes…
                        </p>
                    )}
                    {snapshot && !snapshot.available && (
                        <p className='rounded-lg border border-[#2d2f36] bg-[#18191e] p-4 text-sm text-muted-foreground'>
                            {local
                                ? 'Process readings are available while the local collector is running.'
                                : 'Bring this node online and enable remote Task Manager in its Desktop Settings.'}
                        </p>
                    )}

                    {snapshot?.available && (
                        <TaskTable
                            rows={tableRows}
                            viewMode={viewMode}
                            totalCount={totals.count}
                            truncated={totals.truncated}
                            maxProcessMem={summary.maxProcessMem}
                            sortBy={sortBy}
                            sortDir={sortDir}
                            selectedKey={selectedKey}
                            standalone={standalone}
                            local={local}
                            platform={node.platform}
                            platformMeta={platformMeta}
                            quitGate={quitGate}
                            processActionSupported={processActionSupported}
                            showFileSupported={showFileSupported}
                            actionDisabled={actionDisabled}
                            onToggleSort={toggleSort}
                            onToggleSelect={(key) => setSelectedKey((prev) => toggleSelectedKey(prev, key))}
                            onSelectKey={setSelectedKey}
                            onToggleExpand={handleToggleExpand}
                            onSetExpanded={handleSetExpanded}
                            onRequestAction={requestAction}
                            onShowFile={(pid, started) => void showFile(pid, started)}
                        />
                    )}

                    {selectedItem && (
                        <TaskDetailsPanel
                            item={selectedItem}
                            nodeId={node.id}
                            endpoint={endpoint}
                            platform={node.platform}
                            local={local}
                            platformMeta={platformMeta}
                            quitGate={quitGate}
                            processActionSupported={processActionSupported}
                            processDetailsSupported={processDetailsSupported}
                            showFileSupported={showFileSupported}
                            actionDisabled={actionDisabled}
                            copiedField={copiedField}
                            liveSamples={selectedSamples}
                            onCreateAlert={openAlertEditor}
                            createAlertDisabledReason={
                                signedIn
                                    ? null
                                    : 'Sign in to create process alerts. The NodeStats server checks them, so they are not available in local-only desktop mode.'
                            }
                            onCopy={(field, value) => void copyValue(field, value)}
                            onRequestAction={requestAction}
                            onShowFile={(pid, started) => void showFile(pid, started)}
                            onClose={() => setSelectedKey(null)}
                        />
                    )}

                    {selectedItem && alertEditor && alertEditor.key === selectedKey && (
                        <ProcessRuleEditor
                            nodes={[{ id: node.id, name: node.name }]}
                            initial={alertEditor.draft}
                            current={alertEditor.current}
                            onSaved={() => setAlertEditor(null)}
                            onCancel={() => setAlertEditor(null)}
                        />
                    )}

                    <TaskActionDialogs
                        nodeName={node.name}
                        pending={target}
                        confirmDisabled={Boolean(busy || error || !snapshot?.available || !quitGate.enabled)}
                        onOpenChange={(open) => {
                            if (!open) setTarget(null)
                        }}
                        onConfirm={() => {
                            if (target) void executeAction(target)
                        }}
                    />
                </>
            )}
        </section>
    )
}
