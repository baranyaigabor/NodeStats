import type { MonitorTaskProcess } from '@fullstack-starter/shared'
import {
    addReadings,
    compareReadings,
    matchesProcessFilter,
    processDisplayName,
    processKey,
    processSubtitle,
    sortProcesses,
    type FilterCategory,
    type SortDir,
    type SortKey,
} from './task-model'

export type TaskViewMode = 'list' | 'apps' | 'tree'

export const TASK_VIEW_MODE_STORAGE_KEY_PREFIX = 'nodestats:task-view-mode:'
export const MEMORY_SHARED_PAGES_TOOLTIP = 'Memory sums count shared pages more than once.'
export const TASK_ROW_HEIGHT_PX = 48
export const TASK_VIRTUAL_OVERSCAN = 8
export const TASK_VIRTUAL_THRESHOLD = 40

export interface TaskGroupMetrics {
    processCount: number
    runningCount: number
    sleepingCount: number
    cpu: number
    cpuPartial: boolean
    memory: number
    memoryPartial: boolean
    memoryPercent: number | undefined
    memoryPercentPartial: boolean
    gpuPercent: number | undefined
    gpuPartial: boolean
    networkReceivedPerSec: number | undefined
    networkReceivedPartial: boolean
    networkSentPerSec: number | undefined
    networkSentPartial: boolean
    diskRead: number | undefined
    diskReadPartial: boolean
    diskWritten: number | undefined
    diskWrittenPartial: boolean
    runTime: number | undefined
}

export interface TaskTableRow {
    key: string
    kind: 'process' | 'app-group'
    depth: number
    hasChildren: boolean
    isExpanded: boolean
    posInSet: number
    setSize: number
    dimmed: boolean
    displayName: string
    subtitle?: string
    item?: MonitorTaskProcess
    parentKey?: string
    metrics: TaskGroupMetrics
    isAggregated: boolean
    childCount: number
}

export interface BuildTaskRowsInput {
    processes: readonly MonitorTaskProcess[]
    viewMode: TaskViewMode
    filter: string
    category: FilterCategory
    includeDetails?: boolean
    sortBy: SortKey
    sortDir: SortDir
    expandedKeys: ReadonlySet<string>
}

export interface VirtualWindowInput {
    totalRows: number
    scrollTop: number
    viewportHeight: number
    rowHeight?: number
    overscan?: number
    threshold?: number
}

export interface VirtualWindow {
    startIndex: number
    endIndex: number
    topSpacerPx: number
    bottomSpacerPx: number
    virtualized: boolean
}

export type TreeKeyAction =
    | { type: 'select'; key: string }
    | { type: 'expand'; key: string }
    | { type: 'collapse'; key: string }
    | { type: 'toggle-expand'; key: string }
    | null

const DIGITS_RE = /^\d+$/

export function taskViewModeStorageKey(nodeId: string): string {
    return `${TASK_VIEW_MODE_STORAGE_KEY_PREFIX}${nodeId}`
}

export function isTaskViewMode(value: unknown): value is TaskViewMode {
    return value === 'list' || value === 'apps' || value === 'tree'
}

export function readTaskViewMode(nodeId: string, storage?: Pick<Storage, 'getItem'> | null): TaskViewMode {
    try {
        const target = storage ?? (typeof window !== 'undefined' ? window.localStorage : null)
        const raw = target?.getItem(taskViewModeStorageKey(nodeId))
        return isTaskViewMode(raw) ? raw : 'list'
    } catch {
        return 'list'
    }
}

export function writeTaskViewMode(nodeId: string, mode: TaskViewMode, storage?: Pick<Storage, 'setItem'> | null): void {
    try {
        const target = storage ?? (typeof window !== 'undefined' ? window.localStorage : null)
        target?.setItem(taskViewModeStorageKey(nodeId), mode)
    } catch {
        // Ignore storage quota or privacy-mode failures.
    }
}

/**
 * Parses a numeric `started` string as BigInt so 64-bit kernel start identities (microseconds on
 * macOS, FILETIME on Windows, clock ticks on Linux) compare without IEEE-754 precision loss.
 */
export function parseStarted(started: string): bigint | null {
    return DIGITS_RE.test(started) ? BigInt(started) : null
}

/**
 * Returns true when `parent` started strictly later than `child`, indicating a reused PID.
 */
export function parentStartedAfterChild(
    parent: Pick<MonitorTaskProcess, 'started'>,
    child: Pick<MonitorTaskProcess, 'started'>,
): boolean {
    const parentStart = parseStarted(parent.started)
    const childStart = parseStarted(child.started)
    if (parentStart === null || childStart === null) return false
    return parentStart > childStart
}

/**
 * Builds an acyclic parent map keyed by `pid:started`.
 * - Missing parents and parents that started later than the child (reused PID) become roots.
 * - Cycles are broken deterministically at the member with the smallest PID (tie-break by key) so
 *   traversal is independent of input order and can never hang.
 */
export function resolveParentMap(processes: readonly MonitorTaskProcess[]): {
    byKey: Map<string, MonitorTaskProcess>
    parentOf: Map<string, string>
} {
    const byKey = new Map<string, MonitorTaskProcess>()
    const byPid = new Map<number, MonitorTaskProcess[]>()

    for (const item of processes) {
        const key = processKey(item)
        byKey.set(key, item)
        const bucket = byPid.get(item.pid)
        if (bucket) bucket.push(item)
        else byPid.set(item.pid, [item])
    }

    const parentOf = new Map<string, string>()

    for (const item of processes) {
        const ppid = item.parentPid
        if (ppid == null || ppid <= 0 || ppid === item.pid) continue
        const candidates = byPid.get(ppid)
        if (!candidates?.length) continue

        const childKey = processKey(item)
        let chosen: MonitorTaskProcess | undefined
        for (const candidate of candidates) {
            if (processKey(candidate) === childKey) continue
            if (!parentStartedAfterChild(candidate, item)) {
                chosen = candidate
                break
            }
        }
        if (chosen) parentOf.set(childKey, processKey(chosen))
    }

    // Iteratively detect and break any remaining cycles deterministically.
    const verified = new Set<string>()
    const orderedKeys = [...byKey.keys()].sort((a, b) => {
        const pa = byKey.get(a)!.pid
        const pb = byKey.get(b)!.pid
        return pa - pb || a.localeCompare(b)
    })

    for (const startKey of orderedKeys) {
        if (verified.has(startKey)) continue
        const path: string[] = []
        const pathIndex = new Map<string, number>()
        let current: string | undefined = startKey

        while (current !== undefined && !verified.has(current)) {
            const cycleStart = pathIndex.get(current)
            if (cycleStart !== undefined) {
                const cycle = path.slice(cycleStart)
                let breakKey = cycle[0]
                for (let i = 1; i < cycle.length; i++) {
                    const candidate = cycle[i]
                    const candPid = byKey.get(candidate)!.pid
                    const breakPid = byKey.get(breakKey)!.pid
                    if (candPid < breakPid || (candPid === breakPid && candidate.localeCompare(breakKey) < 0)) {
                        breakKey = candidate
                    }
                }
                parentOf.delete(breakKey)
                // Re-walk from the node just after the broken edge is unnecessary; mark visited up to cycle end.
                for (const member of path) verified.add(member)
                break
            }
            pathIndex.set(current, path.length)
            path.push(current)
            current = parentOf.get(current)
        }

        for (const member of path) verified.add(member)
    }

    return { byKey, parentOf }
}

/**
 * Resolves the Apps-view group label for a process:
 * 1. Its own `appName` when set.
 * 2. The `appName` of its nearest ancestor (stopping before pid 1 — nothing joins pid 1).
 * 3. Its own `name`.
 */
export function resolveAppGroupLabel(
    item: MonitorTaskProcess,
    byKey: ReadonlyMap<string, MonitorTaskProcess>,
    parentOf: ReadonlyMap<string, string>,
): { label: string; fromAppName: boolean } {
    if (item.appName && item.appName.trim().length > 0) {
        return { label: item.appName, fromAppName: true }
    }

    const seen = new Set<string>([processKey(item)])
    let ancestorKey = parentOf.get(processKey(item))

    while (ancestorKey !== undefined && !seen.has(ancestorKey)) {
        seen.add(ancestorKey)
        const ancestor = byKey.get(ancestorKey)
        if (!ancestor || ancestor.pid === 1) break
        if (ancestor.appName && ancestor.appName.trim().length > 0) {
            return { label: ancestor.appName, fromAppName: true }
        }
        ancestorKey = parentOf.get(ancestorKey)
    }

    return { label: item.name, fromAppName: false }
}

function sumOptionalMetric(
    items: readonly MonitorTaskProcess[],
    pick: (item: MonitorTaskProcess) => number | undefined,
): { value: number | undefined; partial: boolean } {
    let sum = 0
    let known = 0
    for (const item of items) {
        const value = pick(item)
        if (value != null && Number.isFinite(value)) {
            sum += value
            known++
        }
    }
    if (known === 0) return { value: undefined, partial: false }
    return { value: sum, partial: known < items.length }
}

function sumRequiredMetric(
    items: readonly MonitorTaskProcess[],
    pick: (item: MonitorTaskProcess) => number | undefined,
): { value: number; partial: boolean } {
    let sum = 0
    let known = 0
    for (const item of items) {
        const value = pick(item)
        if (value != null && Number.isFinite(value)) {
            sum += value
            known++
        }
    }
    return { value: sum, partial: known > 0 && known < items.length }
}

export function aggregateGroupMetrics(items: readonly MonitorTaskProcess[]): TaskGroupMetrics {
    const cpu = sumRequiredMetric(items, (item) => item.cpu)
    const memory = sumRequiredMetric(items, (item) => item.memory)
    const memoryPercent = sumOptionalMetric(items, (item) => item.memoryPercent)
    const gpu = sumOptionalMetric(items, (item) => item.gpuPercent)
    const netRx = sumOptionalMetric(items, (item) => item.networkReceivedPerSec)
    const netTx = sumOptionalMetric(items, (item) => item.networkSentPerSec)
    const diskRead = sumOptionalMetric(items, (item) => item.diskRead)
    const diskWritten = sumOptionalMetric(items, (item) => item.diskWritten)

    let runningCount = 0
    let sleepingCount = 0
    let runTime: number | undefined

    for (const item of items) {
        if (item.status === 'Running') runningCount++
        else if (item.status === 'Sleeping' || item.status === 'Idle') sleepingCount++
        if (item.runTime != null && Number.isFinite(item.runTime)) {
            runTime = runTime == null ? item.runTime : Math.max(runTime, item.runTime)
        }
    }

    return {
        processCount: items.length,
        runningCount,
        sleepingCount,
        cpu: cpu.value,
        cpuPartial: cpu.partial,
        memory: memory.value,
        memoryPartial: memory.partial,
        memoryPercent: memoryPercent.value,
        memoryPercentPartial: memoryPercent.partial,
        gpuPercent: gpu.value,
        gpuPartial: gpu.partial,
        networkReceivedPerSec: netRx.value,
        networkReceivedPartial: netRx.partial,
        networkSentPerSec: netTx.value,
        networkSentPartial: netTx.partial,
        diskRead: diskRead.value,
        diskReadPartial: diskRead.partial,
        diskWritten: diskWritten.value,
        diskWrittenPartial: diskWritten.partial,
        runTime,
    }
}

export function metricsFromProcess(item: MonitorTaskProcess): TaskGroupMetrics {
    return aggregateGroupMetrics([item])
}

export function compareTaskRows(a: TaskTableRow, b: TaskTableRow, sortBy: SortKey, sortDir: SortDir): number {
    const factor = sortDir === 'asc' ? 1 : -1
    let cmp = 0

    switch (sortBy) {
        case 'name':
            cmp = a.displayName.localeCompare(b.displayName)
            break
        case 'status':
            cmp = (a.item?.status ?? '').localeCompare(b.item?.status ?? '')
            break
        case 'user':
            cmp = (a.item?.user ?? '').localeCompare(b.item?.user ?? '')
            break
        case 'pid':
            return (
                compareReadings(a.item?.pid, b.item?.pid, factor) ||
                a.displayName.localeCompare(b.displayName) ||
                a.key.localeCompare(b.key)
            )
        case 'cpu':
            cmp = a.metrics.cpu - b.metrics.cpu
            break
        case 'memory':
            cmp = a.metrics.memory - b.metrics.memory
            break
        case 'gpu':
            return (
                compareReadings(a.metrics.gpuPercent, b.metrics.gpuPercent, factor) ||
                b.metrics.cpu - a.metrics.cpu ||
                a.displayName.localeCompare(b.displayName)
            )
        case 'network':
            return (
                compareReadings(
                    addReadings(a.metrics.networkReceivedPerSec, a.metrics.networkSentPerSec),
                    addReadings(b.metrics.networkReceivedPerSec, b.metrics.networkSentPerSec),
                    factor,
                ) ||
                b.metrics.cpu - a.metrics.cpu ||
                a.displayName.localeCompare(b.displayName)
            )
        case 'disk':
            return (
                compareReadings(
                    addReadings(a.metrics.diskRead, a.metrics.diskWritten),
                    addReadings(b.metrics.diskRead, b.metrics.diskWritten),
                    factor,
                ) ||
                b.metrics.cpu - a.metrics.cpu ||
                a.displayName.localeCompare(b.displayName)
            )
        case 'runTime':
            cmp = (a.metrics.runTime ?? 0) - (b.metrics.runTime ?? 0)
            break
    }

    if (cmp !== 0) return cmp * factor
    return (
        b.metrics.cpu - a.metrics.cpu ||
        b.metrics.memory - a.metrics.memory ||
        a.displayName.localeCompare(b.displayName) ||
        a.key.localeCompare(b.key)
    )
}

function buildListRows(
    processes: readonly MonitorTaskProcess[],
    query: string,
    category: FilterCategory,
    includeDetails: boolean,
    sortBy: SortKey,
    sortDir: SortDir,
): TaskTableRow[] {
    const filtered = processes.filter((item) => matchesProcessFilter(item, query, category, includeDetails))
    const sorted = sortProcesses(filtered, sortBy, sortDir)
    const setSize = sorted.length

    return sorted.map((item, idx) => ({
        key: processKey(item),
        kind: 'process',
        depth: 0,
        hasChildren: false,
        isExpanded: false,
        posInSet: idx + 1,
        setSize,
        dimmed: false,
        displayName: processDisplayName(item),
        subtitle: processSubtitle(item),
        item,
        metrics: metricsFromProcess(item),
        isAggregated: false,
        childCount: 0,
    }))
}

interface AppBucket {
    key: string
    label: string
    labelFromAppName: boolean
    members: MonitorTaskProcess[]
    matched: MonitorTaskProcess[]
}

function buildAppRows(
    processes: readonly MonitorTaskProcess[],
    query: string,
    category: FilterCategory,
    includeDetails: boolean,
    sortBy: SortKey,
    sortDir: SortDir,
    expandedKeys: ReadonlySet<string>,
): TaskTableRow[] {
    const isFiltering = Boolean(query) || category !== 'all'
    const { byKey, parentOf } = resolveParentMap(processes)
    const buckets = new Map<string, AppBucket>()

    for (const item of processes) {
        const { label, fromAppName } = resolveAppGroupLabel(item, byKey, parentOf)
        const groupKey = `app:${label.trim().toLowerCase()}`
        let bucket = buckets.get(groupKey)
        if (!bucket) {
            bucket = { key: groupKey, label, labelFromAppName: fromAppName, members: [], matched: [] }
            buckets.set(groupKey, bucket)
        } else if (fromAppName && !bucket.labelFromAppName) {
            bucket.label = label
            bucket.labelFromAppName = true
        }
        bucket.members.push(item)
        if (!isFiltering || matchesProcessFilter(item, query, category, includeDetails)) {
            bucket.matched.push(item)
        }
    }

    const roots: { row: TaskTableRow; children: MonitorTaskProcess[] }[] = []

    for (const bucket of buckets.values()) {
        if (bucket.matched.length === 0) continue

        if (bucket.members.length === 1) {
            const only = bucket.matched[0]
            roots.push({
                row: {
                    key: processKey(only),
                    kind: 'process',
                    depth: 0,
                    hasChildren: false,
                    isExpanded: false,
                    posInSet: 1,
                    setSize: 1,
                    dimmed: false,
                    displayName: processDisplayName(only),
                    subtitle: processSubtitle(only),
                    item: only,
                    metrics: metricsFromProcess(only),
                    isAggregated: false,
                    childCount: 0,
                },
                children: [],
            })
            continue
        }

        const labelMatchesQuery = Boolean(query) && bucket.label.toLowerCase().includes(query)
        const allMembersMatched = bucket.matched.length === bucket.members.length
        const dimmed = isFiltering && !(allMembersMatched || (category === 'all' && labelMatchesQuery))
        const isExpanded = expandedKeys.has(bucket.key) || (isFiltering && !allMembersMatched)
        const metrics = aggregateGroupMetrics(bucket.matched)

        roots.push({
            row: {
                key: bucket.key,
                kind: 'app-group',
                depth: 0,
                hasChildren: true,
                isExpanded,
                posInSet: 1,
                setSize: 1,
                dimmed,
                displayName: bucket.label,
                subtitle: `${metrics.processCount} ${metrics.processCount === 1 ? 'process' : 'processes'}`,
                metrics,
                isAggregated: true,
                childCount: bucket.matched.length,
            },
            children: sortProcesses(bucket.matched, sortBy, sortDir),
        })
    }

    roots.sort((a, b) => compareTaskRows(a.row, b.row, sortBy, sortDir))

    const rows: TaskTableRow[] = []
    const rootSetSize = roots.length

    for (let i = 0; i < roots.length; i++) {
        const { row, children } = roots[i]
        rows.push({ ...row, posInSet: i + 1, setSize: rootSetSize })
        if (row.isExpanded && children.length > 0) {
            const childSetSize = children.length
            for (let j = 0; j < children.length; j++) {
                const child = children[j]
                rows.push({
                    key: processKey(child),
                    kind: 'process',
                    depth: 1,
                    hasChildren: false,
                    isExpanded: false,
                    posInSet: j + 1,
                    setSize: childSetSize,
                    dimmed: false,
                    displayName: processDisplayName(child),
                    subtitle: processSubtitle(child),
                    item: child,
                    parentKey: row.key,
                    metrics: metricsFromProcess(child),
                    isAggregated: false,
                    childCount: 0,
                })
            }
        }
    }

    return rows
}

function buildTreeRows(
    processes: readonly MonitorTaskProcess[],
    query: string,
    category: FilterCategory,
    includeDetails: boolean,
    sortBy: SortKey,
    sortDir: SortDir,
    expandedKeys: ReadonlySet<string>,
): TaskTableRow[] {
    const isFiltering = Boolean(query) || category !== 'all'
    const { byKey, parentOf } = resolveParentMap(processes)

    const childrenByParent = new Map<string, string[]>()
    const rootKeys: string[] = []

    for (const [key] of byKey) {
        const parentKey = parentOf.get(key)
        if (parentKey === undefined) {
            rootKeys.push(key)
        } else {
            const bucket = childrenByParent.get(parentKey)
            if (bucket) bucket.push(key)
            else childrenByParent.set(parentKey, [key])
        }
    }

    const directMatch = new Map<string, boolean>()
    for (const [key, item] of byKey) {
        directMatch.set(key, !isFiltering || matchesProcessFilter(item, query, category, includeDetails))
    }

    // Iterative post-order traversal to avoid stack overflows on deep process chains.
    const order: string[] = []
    const stack: string[] = [...rootKeys]
    const seen = new Set<string>()
    while (stack.length > 0) {
        const key = stack.pop()!
        if (seen.has(key)) continue
        seen.add(key)
        order.push(key)
        const kids = childrenByParent.get(key)
        if (kids) {
            for (const kid of kids) stack.push(kid)
        }
    }

    const hasMatchingDescendant = new Map<string, boolean>()
    const visibleItems = new Map<string, MonitorTaskProcess[]>()
    const visibleChildren = new Map<string, string[]>()

    for (let i = order.length - 1; i >= 0; i--) {
        const key = order[i]
        const item = byKey.get(key)!
        const kids = childrenByParent.get(key) ?? []
        const keptKids: string[] = []
        let descMatch = false
        const subtree: MonitorTaskProcess[] = [item]

        for (const kid of kids) {
            const kidSelf = directMatch.get(kid) ?? false
            const kidDesc = hasMatchingDescendant.get(kid) ?? false
            if (!isFiltering || kidSelf || kidDesc) {
                keptKids.push(kid)
                if (kidSelf || kidDesc) descMatch = true
                const kidSubtree = visibleItems.get(kid)
                if (kidSubtree) {
                    for (const sub of kidSubtree) subtree.push(sub)
                }
            }
        }

        hasMatchingDescendant.set(key, descMatch)
        visibleChildren.set(key, keptKids)
        visibleItems.set(key, subtree)
    }

    const rowCache = new Map<string, TaskTableRow>()
    for (const key of order) {
        const item = byKey.get(key)!
        const keptKids = visibleChildren.get(key) ?? []
        const selfMatch = directMatch.get(key) ?? false
        const descMatch = hasMatchingDescendant.get(key) ?? false
        if (isFiltering && !selfMatch && !descMatch) continue

        const subtree = visibleItems.get(key) ?? [item]
        const hasChildren = keptKids.length > 0
        const isExpanded = hasChildren && (expandedKeys.has(key) || (isFiltering && descMatch))

        rowCache.set(key, {
            key,
            kind: 'process',
            depth: 0,
            hasChildren,
            isExpanded,
            posInSet: 1,
            setSize: 1,
            dimmed: isFiltering && !selfMatch,
            displayName: processDisplayName(item),
            subtitle: processSubtitle(item),
            item,
            parentKey: parentOf.get(key),
            metrics: hasChildren ? aggregateGroupMetrics(subtree) : metricsFromProcess(item),
            isAggregated: hasChildren,
            childCount: keptKids.length,
        })
    }

    const visibleRoots = rootKeys
        .filter((key) => rowCache.has(key))
        .sort((a, b) => compareTaskRows(rowCache.get(a)!, rowCache.get(b)!, sortBy, sortDir))

    const result: TaskTableRow[] = []
    const traverse: { key: string; depth: number; posInSet: number; setSize: number }[] = []

    for (let i = visibleRoots.length - 1; i >= 0; i--) {
        traverse.push({ key: visibleRoots[i], depth: 0, posInSet: i + 1, setSize: visibleRoots.length })
    }

    while (traverse.length > 0) {
        const frame = traverse.pop()!
        const row = rowCache.get(frame.key)!
        result.push({
            ...row,
            depth: frame.depth,
            posInSet: frame.posInSet,
            setSize: frame.setSize,
        })

        if (row.isExpanded) {
            const kids = (visibleChildren.get(frame.key) ?? [])
                .filter((k) => rowCache.has(k))
                .sort((a, b) => compareTaskRows(rowCache.get(a)!, rowCache.get(b)!, sortBy, sortDir))
            for (let i = kids.length - 1; i >= 0; i--) {
                traverse.push({ key: kids[i], depth: frame.depth + 1, posInSet: i + 1, setSize: kids.length })
            }
        }
    }

    return result
}

export function buildTaskTableRows(input: BuildTaskRowsInput): TaskTableRow[] {
    const query = input.filter.trim().toLowerCase()
    const includeDetails = input.includeDetails ?? true
    switch (input.viewMode) {
        case 'list':
            return buildListRows(input.processes, query, input.category, includeDetails, input.sortBy, input.sortDir)
        case 'apps':
            return buildAppRows(
                input.processes,
                query,
                input.category,
                includeDetails,
                input.sortBy,
                input.sortDir,
                input.expandedKeys,
            )
        case 'tree':
            return buildTreeRows(
                input.processes,
                query,
                input.category,
                includeDetails,
                input.sortBy,
                input.sortDir,
                input.expandedKeys,
            )
    }
}

export function computeVirtualWindow({
    totalRows,
    scrollTop,
    viewportHeight,
    rowHeight = TASK_ROW_HEIGHT_PX,
    overscan = TASK_VIRTUAL_OVERSCAN,
    threshold = TASK_VIRTUAL_THRESHOLD,
}: VirtualWindowInput): VirtualWindow {
    if (totalRows <= 0) {
        return { startIndex: 0, endIndex: 0, topSpacerPx: 0, bottomSpacerPx: 0, virtualized: false }
    }
    if (totalRows <= threshold || rowHeight <= 0 || viewportHeight <= 0) {
        return { startIndex: 0, endIndex: totalRows, topSpacerPx: 0, bottomSpacerPx: 0, virtualized: false }
    }

    const safeScrollTop = Math.max(0, Number.isFinite(scrollTop) ? scrollTop : 0)
    const rawStart = Math.floor(safeScrollTop / rowHeight)
    const visibleCount = Math.ceil(viewportHeight / rowHeight)
    const startIndex = Math.max(0, Math.min(totalRows - 1, rawStart - overscan))
    const endIndex = Math.min(totalRows, rawStart + visibleCount + overscan)

    return {
        startIndex,
        endIndex,
        topSpacerPx: startIndex * rowHeight,
        bottomSpacerPx: Math.max(0, (totalRows - endIndex) * rowHeight),
        virtualized: true,
    }
}

export function resolveTreeKeyAction(
    rows: readonly TaskTableRow[],
    selectedKey: string | null,
    key: string,
): TreeKeyAction {
    if (rows.length === 0) return null
    const index = selectedKey ? rows.findIndex((row) => row.key === selectedKey) : -1
    const current = index >= 0 ? rows[index] : undefined

    switch (key) {
        case 'ArrowDown':
            if (index < 0) return { type: 'select', key: rows[0].key }
            if (index + 1 < rows.length) return { type: 'select', key: rows[index + 1].key }
            return null
        case 'ArrowUp':
            if (index < 0) return { type: 'select', key: rows[rows.length - 1].key }
            if (index > 0) return { type: 'select', key: rows[index - 1].key }
            return null
        case 'ArrowRight':
            if (!current) return null
            if (current.hasChildren && !current.isExpanded) {
                return { type: 'expand', key: current.key }
            }
            if (current.hasChildren && current.isExpanded && index + 1 < rows.length) {
                const next = rows[index + 1]
                if (next.parentKey === current.key) return { type: 'select', key: next.key }
            }
            return null
        case 'ArrowLeft':
            if (!current) return null
            if (current.hasChildren && current.isExpanded) {
                return { type: 'collapse', key: current.key }
            }
            if (current.parentKey) {
                return { type: 'select', key: current.parentKey }
            }
            return null
        case 'Enter':
        case ' ':
            if (!current) return null
            if (current.hasChildren && current.kind === 'app-group') {
                return { type: 'toggle-expand', key: current.key }
            }
            return null
        default:
            return null
    }
}
