import type {
    MonitorProcessActionKind,
    MonitorProcessActionScope,
    MonitorProcessPriority,
    MonitorTaskProcess,
    MonitorTasks,
    MonitorTaskTarget,
    NodeCapabilityStatus,
} from '@fullstack-starter/shared'

export const TASK_MANAGER_REFRESH_MS = 1000

export type SortKey = 'name' | 'status' | 'user' | 'pid' | 'cpu' | 'memory' | 'gpu' | 'network' | 'disk' | 'runTime'
export type SortDir = 'asc' | 'desc'
export type FilterCategory = 'all' | 'active' | 'apps' | 'memory' | 'io'
export type CopiedField = 'exe' | 'command'
export type TaskJob = NonNullable<MonitorTasks['job']>
export type TaskJobStatus = TaskJob['status']
export type TaskTarget = MonitorTaskTarget & { name: string }

export interface PendingTaskAction {
    target: TaskTarget
    action: MonitorProcessActionKind
    scope: MonitorProcessActionScope
    priority?: MonitorProcessPriority
    descendants?: TaskTarget[]
    isUnixLowerPriorityWarning?: boolean
}

export const PRIORITY_OPTIONS: readonly { value: MonitorProcessPriority; label: string }[] = [
    { value: 'low', label: 'Low' },
    { value: 'belowNormal', label: 'Below normal' },
    { value: 'normal', label: 'Normal' },
]

export interface TaskTotals {
    count: number
    running: number
    sleeping: number
    cpu: number
    memory: number
}

/**
 * Extends the shared `MonitorTasks` wire type with optional TM1/TM3 summary fields so the UI works
 * identically against older servers (without `totals`/`truncated`) and newer ones.
 */
export type MonitorTasksSnapshot = MonitorTasks & {
    totals?: Partial<TaskTotals>
    truncated?: boolean
}

export interface ResolvedTaskTotals extends TaskTotals {
    shownCount: number
    truncated: boolean
}

export interface TaskPlatformMeta {
    windows: boolean
    ioLabel: string
    ioTitle: string
    ioLabels: readonly [string, string]
    networkLabel: string
    networkLabels: readonly [string, string]
}

export interface TaskSummary {
    count: number
    running: number
    sleeping: number
    apps: number
    totalCpu: number
    topCpu: MonitorTaskProcess | undefined
    totalMem: number
    totalMemPct: number | undefined
    maxProcessMem: number
    topMem: MonitorTaskProcess | undefined
    diskRead: number | undefined
    diskWritten: number | undefined
}

export interface TaskFilterPill {
    id: FilterCategory
    label: string
    count?: number
    tone: string
}

export const jobMessages: Record<TaskJobStatus, string> = {
    queued: 'Waiting for the node',
    sent: 'Waiting for the result',
    expired: 'Request expired before delivery',
    unknown: 'The node did not report a result',
    stopped: 'Force quit accepted by the host',
    exited: 'Process exited',
    stillRunning: 'Still running — the app may be asking to save unsaved work',
    done: 'Action completed',
    notSupported: 'Action is not supported for this process or host',
    denied: 'Action was denied by policy or permissions',
    unavailable: 'The process changed or could no longer be modified',
    failed: 'The host could not complete this action',
}

export function getShowFileLabel(platform?: string): string {
    if (platform === 'macos' || platform === 'darwin') return 'Show in Finder'
    if (platform === 'windows') return 'Show in Explorer'
    return 'Show in file manager'
}

export function isSuspendedProcess(item: Pick<MonitorTaskProcess, 'status'>): boolean {
    return item.status === 'Stopped'
}

export function isUnixPlatform(platform?: string): boolean {
    return platform === 'linux' || platform === 'macos' || platform === 'darwin'
}

export function shouldConfirmProcessAction(
    action: MonitorProcessActionKind,
    _scope: MonitorProcessActionScope,
    platform?: string,
): boolean {
    if (action === 'resume') return false
    if (action === 'setPriority') return isUnixPlatform(platform)
    return true
}

export function formatProcessActionJobMessage(job: TaskJob): string {
    const base = job.reason || jobMessages[job.status]
    if (!job.counts) return base
    const { done, skipped, failed } = job.counts
    const parts = [`${done} done`]
    if (skipped > 0) parts.push(`${skipped} skipped`)
    if (failed > 0) parts.push(`${failed} failed`)
    return `${base} (${parts.join(', ')})`
}

export function getElevatedAgentHint(capabilities?: NodeCapabilityStatus): string | undefined {
    if (capabilities?.reasons?.processKill === 'engineDenied') {
        return 'Process actions are disabled because the agent runs with elevated privileges (root on Unix or an elevated token on Windows). Run the agent as a normal user to enable process actions.'
    }
    return undefined
}

/**
 * Collects live descendant processes of `root` for previewing tree actions in confirmation dialogs.
 * Guards against parent PID reuse and cycles.
 */
export function collectDescendantTargets(
    processes: readonly MonitorTaskProcess[],
    root: Pick<MonitorTaskProcess, 'pid' | 'started'>,
): TaskTarget[] {
    const byParent = new Map<number, MonitorTaskProcess[]>()
    let rootItem: MonitorTaskProcess | undefined
    for (const proc of processes) {
        if (proc.pid === root.pid && proc.started === root.started) rootItem = proc
        if (proc.parentPid != null && proc.parentPid >= 2) {
            const list = byParent.get(proc.parentPid)
            if (list) list.push(proc)
            else byParent.set(proc.parentPid, [proc])
        }
    }
    const visited = new Set<number>([root.pid])
    const queue: Array<{ pid: number; started: number }> = [
        { pid: root.pid, started: Number(rootItem?.started ?? root.started) },
    ]
    const out: TaskTarget[] = []
    while (queue.length > 0) {
        const current = queue.shift()!
        const children = byParent.get(current.pid)
        if (!children) continue
        for (const child of children) {
            if (visited.has(child.pid)) continue
            const childStart = Number(child.started)
            if (
                Number.isFinite(childStart) &&
                Number.isFinite(current.started) &&
                childStart > 0 &&
                current.started > 0 &&
                childStart < current.started
            ) {
                continue
            }
            visited.add(child.pid)
            out.push(toTaskTarget(child))
            queue.push({ pid: child.pid, started: childStart })
        }
    }
    return out
}

export const badgeTones = [
    'border-[#ff8248]/35 bg-[#ff8248]/15 text-[#ff9f6e]',
    'border-sky-400/35 bg-sky-500/15 text-sky-300',
    'border-violet-400/35 bg-violet-500/15 text-violet-300',
    'border-emerald-400/35 bg-emerald-500/15 text-emerald-300',
    'border-amber-400/35 bg-amber-500/15 text-amber-300',
    'border-rose-400/35 bg-rose-500/15 text-rose-300',
] as const

export const statusStyles: Record<string, string> = {
    Running: 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300',
    Sleeping: 'border-sky-500/30 bg-sky-500/12 text-sky-300',
    Idle: 'border-slate-500/30 bg-slate-500/15 text-slate-300',
    Stopped: 'border-amber-500/35 bg-amber-500/15 text-amber-300',
    Zombie: 'border-rose-500/40 bg-rose-500/15 text-rose-300',
    Waiting: 'border-violet-500/35 bg-violet-500/15 text-violet-300',
}

const IO_LABELS = ['Read', 'Write'] as const
const NETWORK_LABELS = ['Received per second', 'Sent per second'] as const
const HEAVY_MEMORY_BYTES = 100 * 1024 * 1024

export function getTaskPlatformMeta(platform?: string): TaskPlatformMeta {
    const windows = platform === 'windows'
    return {
        windows,
        ioLabel: windows ? 'Process I/O' : 'Disk I/O',
        ioTitle: windows ? 'Combined file, network, and device I/O' : 'Disk bytes transferred since the last sample',
        ioLabels: IO_LABELS,
        networkLabel: platform === 'linux' ? 'Network (TCP)' : 'Network',
        networkLabels: NETWORK_LABELS,
    }
}

export function getJobMessage(status: TaskJobStatus): string {
    return jobMessages[status]
}

export function getSearchPlaceholder(local: boolean): string {
    return local ? 'Filter name, app, PID, user, status, path, command…' : 'Filter name, app, PID, user, status…'
}

function finiteNonNegative(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * Reads real process totals from TM1/TM3 responses when provided, falling back field-by-field to
 * the computed array summary for older servers.
 */
export function resolveTaskTotals(
    snapshot: MonitorTasksSnapshot | undefined,
    summary: TaskSummary,
): ResolvedTaskTotals {
    const raw = snapshot?.totals
    return {
        count: finiteNonNegative(raw?.count) ?? summary.count,
        running: finiteNonNegative(raw?.running) ?? summary.running,
        sleeping: finiteNonNegative(raw?.sleeping) ?? summary.sleeping,
        cpu: finiteNonNegative(raw?.cpu) ?? summary.totalCpu,
        memory: finiteNonNegative(raw?.memory) ?? summary.totalMem,
        shownCount: snapshot?.processes.length ?? summary.count,
        truncated: snapshot?.truncated === true,
    }
}

export function hashTone(seed: string): string {
    let hash = 0
    for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0
    return badgeTones[hash % badgeTones.length]
}

export function formatRunTime(seconds?: number): string {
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

export function cpuHeatColor(cpu: number): { text: string; bar: string } {
    if (cpu >= 80) return { text: 'text-rose-400', bar: 'bg-gradient-to-r from-orange-500 to-rose-500' }
    if (cpu >= 35) return { text: 'text-[#ff925c]', bar: 'bg-gradient-to-r from-amber-500 to-[#ff8248]' }
    if (cpu >= 10) return { text: 'text-amber-300', bar: 'bg-amber-400' }
    return { text: 'text-emerald-300', bar: 'bg-emerald-400/80' }
}

export function processKey(item: Pick<MonitorTaskProcess, 'pid' | 'started'>): string {
    return `${item.pid}:${item.started}`
}

export function processDisplayName(item: Pick<MonitorTaskProcess, 'name' | 'appName'>): string {
    return item.appName ?? item.name
}

export function processSubtitle(
    item: Pick<MonitorTaskProcess, 'name' | 'appName' | 'exe' | 'command'>,
): string | undefined {
    return item.appName && item.appName.toLowerCase() !== item.name.toLowerCase() ? item.name : item.exe || item.command
}

export function toTaskTarget(item: Pick<MonitorTaskProcess, 'pid' | 'started' | 'name' | 'appName'>): TaskTarget {
    return {
        pid: item.pid,
        started: item.started,
        name: processDisplayName(item),
    }
}

export function toggleSelectedKey(currentKey: string | null, clickedKey: string): string | null {
    return currentKey === clickedKey ? null : clickedKey
}

export function resolveSelectedProcess(
    processes: readonly MonitorTaskProcess[],
    selectedKey: string | null,
): MonitorTaskProcess | null {
    if (!selectedKey) return null
    return processes.find((item) => processKey(item) === selectedKey) ?? null
}

export function memorySharePercent(
    item: Pick<MonitorTaskProcess, 'memory' | 'memoryPercent'>,
    maxProcessMem: number,
): number {
    return item.memoryPercent ?? (maxProcessMem > 0 ? (item.memory / maxProcessMem) * 100 : 0)
}

export function addReadings(read: number | undefined, written: number | undefined): number | undefined {
    return read == null && written == null ? undefined : (read ?? 0) + (written ?? 0)
}

export function compareReadings(a: number | undefined, b: number | undefined, direction: number): number {
    if (a == null) return b == null ? 0 : 1
    if (b == null) return -1
    return (a - b) * direction
}

export function defaultSortDir(column: SortKey): SortDir {
    return column === 'name' || column === 'user' || column === 'status' ? 'asc' : 'desc'
}

export function toggleSortState(
    currentBy: SortKey,
    currentDir: SortDir,
    column: SortKey,
): { sortBy: SortKey; sortDir: SortDir } {
    if (currentBy === column) {
        return { sortBy: column, sortDir: currentDir === 'desc' ? 'asc' : 'desc' }
    }
    return { sortBy: column, sortDir: defaultSortDir(column) }
}

export function summarizeProcesses(processes: readonly MonitorTaskProcess[]): TaskSummary {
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

    for (const item of processes) {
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
        count: processes.length,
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
}

export function matchesProcessFilter(
    item: MonitorTaskProcess,
    normalizedQuery: string,
    category: FilterCategory,
    includeDetails = true,
): boolean {
    if (category === 'active' && item.cpu < 1 && item.status !== 'Running') return false
    if (category === 'apps' && !item.appName && !item.canQuit) return false
    if (category === 'memory' && item.memory < HEAVY_MEMORY_BYTES) return false
    if (category === 'io' && (item.diskRead ?? 0) === 0 && (item.diskWritten ?? 0) === 0) return false
    if (!normalizedQuery) return true
    if (
        item.name.toLowerCase().includes(normalizedQuery) ||
        (item.appName?.toLowerCase().includes(normalizedQuery) ?? false) ||
        String(item.pid).includes(normalizedQuery) ||
        (item.user?.toLowerCase().includes(normalizedQuery) ?? false) ||
        (item.status?.toLowerCase().includes(normalizedQuery) ?? false)
    ) {
        return true
    }
    if (!includeDetails) return false
    return (
        (item.exe?.toLowerCase().includes(normalizedQuery) ?? false) ||
        (item.command?.toLowerCase().includes(normalizedQuery) ?? false)
    )
}

export function filterProcesses(
    processes: readonly MonitorTaskProcess[],
    filter: string,
    category: FilterCategory,
    includeDetails = true,
): MonitorTaskProcess[] {
    const query = filter.trim().toLowerCase()
    return processes.filter((item) => matchesProcessFilter(item, query, category, includeDetails))
}

export function sortProcesses(
    processes: readonly MonitorTaskProcess[],
    sortBy: SortKey,
    sortDir: SortDir,
): MonitorTaskProcess[] {
    const factor = sortDir === 'asc' ? 1 : -1
    return [...processes].sort((a, b) => {
        let cmp = 0
        switch (sortBy) {
            case 'name':
                cmp = processDisplayName(a).localeCompare(processDisplayName(b))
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
}

export function filterAndSortProcesses(
    processes: readonly MonitorTaskProcess[],
    filter: string,
    category: FilterCategory,
    sortBy: SortKey,
    sortDir: SortDir,
    includeDetails = true,
): MonitorTaskProcess[] {
    return sortProcesses(filterProcesses(processes, filter, category, includeDetails), sortBy, sortDir)
}

export function buildFilterPills(count: number, apps: number, ioLabel: string): TaskFilterPill[] {
    return [
        {
            id: 'all',
            label: 'All',
            count,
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
            count: apps,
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
}
