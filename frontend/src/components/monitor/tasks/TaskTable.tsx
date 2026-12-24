'use client'

import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import {
    LuAppWindow,
    LuArrowUpDown,
    LuChevronDown,
    LuChevronRight,
    LuClock3,
    LuCpu,
    LuFolderOpen,
    LuLayers,
    LuEllipsis,
    LuPause,
    LuPlay,
} from 'react-icons/lu'
import type {
    CapabilityGate,
    MonitorProcessActionKind,
    MonitorProcessActionScope,
    MonitorProcessPriority,
} from '@fullstack-starter/shared'
import { Button } from '@/components/ui/button'
import { fmt } from '../data'
import ProcessTransfer from './ProcessTransfer'
import {
    PRIORITY_OPTIONS,
    cpuHeatColor,
    formatRunTime,
    getShowFileLabel,
    hashTone,
    isSuspendedProcess,
    statusStyles,
    toTaskTarget,
    type SortDir,
    type SortKey,
    type TaskPlatformMeta,
    type TaskTarget,
} from './task-model'
import {
    MEMORY_SHARED_PAGES_TOOLTIP,
    TASK_ROW_HEIGHT_PX,
    computeVirtualWindow,
    resolveTreeKeyAction,
    type TaskTableRow,
    type TaskViewMode,
} from './task-tree'

export interface TaskTableProps {
    rows: readonly TaskTableRow[]
    viewMode: TaskViewMode
    totalCount: number
    truncated: boolean
    maxProcessMem: number
    sortBy: SortKey
    sortDir: SortDir
    selectedKey: string | null
    standalone: boolean
    local: boolean
    platform?: string
    platformMeta: TaskPlatformMeta
    quitGate: CapabilityGate
    processActionSupported: boolean
    showFileSupported: boolean
    actionDisabled: boolean
    onToggleSort: (column: SortKey) => void
    onToggleSelect: (key: string) => void
    onSelectKey: (key: string) => void
    onToggleExpand: (key: string) => void
    onSetExpanded: (key: string, expanded: boolean) => void
    onRequestAction: (
        target: TaskTarget,
        action: MonitorProcessActionKind,
        scope: MonitorProcessActionScope,
        priority?: MonitorProcessPriority,
    ) => void
    onShowFile: (pid: number, started: string) => void
}

interface MenuAnchor {
    rowKey: string
    target: TaskTarget
    canQuit: boolean
    suspended: boolean
    top: number
    left: number
}

interface TaskRowProps {
    row: TaskTableRow
    isTreeGrid: boolean
    isSelected: boolean
    maxProcessMem: number
    local: boolean
    platformMeta: TaskPlatformMeta
    quitGate: CapabilityGate
    processActionSupported: boolean
    showFileSupported: boolean
    actionDisabled: boolean
    onRowClick: (row: TaskTableRow) => void
    onToggleExpand: (key: string) => void
    onRequestAction: (
        target: TaskTarget,
        action: MonitorProcessActionKind,
        scope: MonitorProcessActionScope,
        priority?: MonitorProcessPriority,
    ) => void
    onOpenMenu: (anchor: MenuAnchor) => void
}

function buildColumns(platformMeta: TaskPlatformMeta): readonly (readonly [SortKey, string, string?])[] {
    return [
        ['name', 'App / Process'],
        ['status', 'Status'],
        ['user', 'User'],
        ['pid', 'PID'],
        ['cpu', 'CPU'],
        ['memory', 'Memory'],
        ['gpu', 'GPU', 'Process GPU utilization where reported by the graphics driver'],
        ['network', platformMeta.networkLabel, 'Per-process receive and send rates'],
        ['disk', platformMeta.ioLabel, platformMeta.ioTitle],
        ['runTime', 'Uptime'],
    ]
}

function rowMemoryShare(row: TaskTableRow, maxProcessMem: number): number {
    if (!row.isAggregated && row.metrics.memoryPercent != null) return row.metrics.memoryPercent
    if (row.metrics.memoryPercent != null && !row.metrics.memoryPercentPartial) {
        return Math.min(100, row.metrics.memoryPercent)
    }
    return maxProcessMem > 0 ? Math.min(100, (row.metrics.memory / maxProcessMem) * 100) : 0
}

function TaskRow({
    row,
    isTreeGrid,
    isSelected,
    maxProcessMem,
    local,
    platformMeta,
    quitGate,
    processActionSupported,
    showFileSupported,
    actionDisabled,
    onRowClick,
    onToggleExpand,
    onRequestAction,
    onOpenMenu,
}: TaskRowProps) {
    const item = row.item
    const suspended = item ? isSuspendedProcess(item) : false
    const metrics = row.metrics
    const cpuHeat = cpuHeatColor(metrics.cpu)
    const memShare = rowMemoryShare(row, maxProcessMem)
    const tone = hashTone(row.displayName)
    const Icon = row.kind === 'app-group' ? LuLayers : item?.appName || item?.canQuit ? LuAppWindow : LuCpu
    const cellRole = isTreeGrid ? 'gridcell' : undefined
    const cpuPrefix = metrics.cpuPartial ? '≥' : ''
    const memPrefix = metrics.memoryPartial ? '≥' : ''
    const memPctPrefix = metrics.memoryPercentPartial && metrics.memoryPercent != null ? '≥' : ''
    const gpuPrefix = metrics.gpuPartial && metrics.gpuPercent != null ? '≥' : ''
    const memoryTooltip = row.isAggregated
        ? metrics.memoryPartial
            ? `${MEMORY_SHARED_PAGES_TOOLTIP} Lower bound; some members are missing.`
            : MEMORY_SHARED_PAGES_TOOLTIP
        : undefined
    const showExpandControl = isTreeGrid && row.hasChildren
    const indentPx = isTreeGrid ? row.depth * 18 : 0

    return (
        <tr
            role={isTreeGrid ? 'row' : undefined}
            aria-level={isTreeGrid ? row.depth + 1 : undefined}
            aria-posinset={isTreeGrid ? row.posInSet : undefined}
            aria-setsize={isTreeGrid ? row.setSize : undefined}
            aria-expanded={showExpandControl ? row.isExpanded : undefined}
            aria-selected={isTreeGrid ? isSelected : undefined}
            onClick={() => onRowClick(row)}
            className={`h-[48px] cursor-pointer border-t border-[#1f2128] transition-colors ${
                isSelected ? 'bg-primary/10' : 'hover:bg-[#191b21]'
            } ${row.dimmed ? 'opacity-55' : ''}`}
            style={{ height: `${TASK_ROW_HEIGHT_PX}px` }}
        >
            <th
                scope='row'
                role={isTreeGrid ? 'rowheader' : undefined}
                className='overflow-hidden px-3 py-1 font-normal'
            >
                <div
                    className='flex min-w-0 items-center gap-2'
                    style={indentPx ? { paddingLeft: indentPx } : undefined}
                >
                    {isTreeGrid && (
                        <span className='inline-flex w-4 shrink-0 items-center justify-center'>
                            {showExpandControl && (
                                <button
                                    type='button'
                                    aria-label={`${row.isExpanded ? 'Collapse' : 'Expand'} ${row.displayName}`}
                                    aria-expanded={row.isExpanded}
                                    onClick={(event) => {
                                        event.stopPropagation()
                                        onToggleExpand(row.key)
                                    }}
                                    className='rounded p-0.5 text-muted-foreground transition-colors hover:bg-[#2a2d38] hover:text-foreground'
                                >
                                    {row.isExpanded ? (
                                        <LuChevronDown className='size-3.5' aria-hidden='true' />
                                    ) : (
                                        <LuChevronRight className='size-3.5' aria-hidden='true' />
                                    )}
                                </button>
                            )}
                        </span>
                    )}
                    <span
                        className={`inline-flex size-7 shrink-0 items-center justify-center rounded-lg border ${tone}`}
                        aria-hidden='true'
                    >
                        <Icon className='size-3.5' />
                    </span>
                    <div className='min-w-0 flex-1 overflow-hidden'>
                        <div className='flex min-w-0 items-center gap-1.5'>
                            <span className='truncate font-medium text-foreground' title={row.displayName}>
                                {row.displayName}
                            </span>
                            {suspended && (
                                <span className='shrink-0 rounded-full border border-amber-500/40 bg-amber-500/15 px-1.5 py-px text-[10px] font-medium text-amber-200'>
                                    Suspended
                                </span>
                            )}
                            {row.isAggregated && (
                                <span
                                    className='shrink-0 rounded bg-[#252832] px-1.5 py-px font-mono text-[10px] tabular-nums text-muted-foreground'
                                    title={`${metrics.processCount} ${metrics.processCount === 1 ? 'process' : 'processes'}`}
                                >
                                    {metrics.processCount}
                                </span>
                            )}
                        </div>
                        {row.subtitle && (
                            <div className='truncate font-mono text-[10px] text-muted-foreground' title={row.subtitle}>
                                {row.subtitle}
                            </div>
                        )}
                    </div>
                </div>
            </th>
            <td role={cellRole} className='whitespace-nowrap px-3 py-1'>
                {item?.status ? (
                    <span
                        className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                            statusStyles[item.status] ?? 'border-[#343640] bg-[#1e2026] text-muted-foreground'
                        }`}
                    >
                        {item.status}
                    </span>
                ) : row.isAggregated ? (
                    <span className='font-mono text-[10px] text-muted-foreground'>
                        {metrics.runningCount > 0 ? `${metrics.runningCount} run` : `${metrics.processCount} procs`}
                    </span>
                ) : (
                    <span className='text-muted-foreground'>—</span>
                )}
            </td>
            <td role={cellRole} className='max-w-28 truncate px-3 py-1 font-mono text-[11px]'>
                {item?.user ? (
                    <span
                        className={item.user === 'root' || item.user === 'SYSTEM' ? 'text-amber-300' : 'text-slate-300'}
                        title={item.user}
                    >
                        {item.user}
                    </span>
                ) : (
                    <span className='text-muted-foreground'>—</span>
                )}
            </td>
            <td role={cellRole} className='whitespace-nowrap px-3 py-1 font-mono tabular-nums text-muted-foreground'>
                {item ? item.pid : '—'}
            </td>
            <td role={cellRole} className='min-w-28 px-3 py-1'>
                <div className='flex items-center justify-between gap-2 font-mono tabular-nums'>
                    <span
                        className={`font-medium ${cpuHeat.text}`}
                        title={metrics.cpuPartial ? 'Lower bound; some members are missing' : undefined}
                    >
                        {cpuPrefix}
                        {fmt(metrics.cpu, '%')}
                    </span>
                </div>
                <div className='mt-1 h-1 w-24 overflow-hidden rounded-full bg-[#22242c]'>
                    <div
                        className={`h-full rounded-full ${cpuHeat.bar}`}
                        style={{ width: `${Math.min(100, Math.max(0, metrics.cpu))}%` }}
                    />
                </div>
            </td>
            <td role={cellRole} className='min-w-32 px-3 py-1' title={memoryTooltip}>
                <div className='flex items-baseline justify-between gap-1.5 font-mono tabular-nums'>
                    <span className='text-foreground'>
                        {memPrefix}
                        {fmt(metrics.memory, 'B')}
                    </span>
                    {metrics.memoryPercent != null && (
                        <span className='text-[10px] text-sky-300'>
                            {memPctPrefix}
                            {metrics.memoryPercent.toFixed(1)}%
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
            <td role={cellRole} className='whitespace-nowrap px-3 py-1 font-mono text-[11px] tabular-nums'>
                <span
                    title={
                        metrics.gpuPercent == null
                            ? 'Unavailable'
                            : metrics.gpuPartial
                              ? 'Lower bound; some members are missing'
                              : undefined
                    }
                >
                    {gpuPrefix}
                    {fmt(metrics.gpuPercent, '%')}
                </span>
            </td>
            <td role={cellRole} className='whitespace-nowrap px-3 py-1 font-mono text-[11px] tabular-nums'>
                <ProcessTransfer
                    received={metrics.networkReceivedPerSec}
                    sent={metrics.networkSentPerSec}
                    receivedPartial={metrics.networkReceivedPartial}
                    sentPartial={metrics.networkSentPartial}
                    labels={platformMeta.networkLabels}
                    unit='B/s'
                />
            </td>
            <td role={cellRole} className='whitespace-nowrap px-3 py-1 font-mono text-[11px] tabular-nums'>
                <ProcessTransfer
                    received={metrics.diskRead}
                    sent={metrics.diskWritten}
                    receivedPartial={metrics.diskReadPartial}
                    sentPartial={metrics.diskWrittenPartial}
                    labels={platformMeta.ioLabels}
                    unit='B'
                />
            </td>
            <td
                role={cellRole}
                className='whitespace-nowrap px-3 py-1 font-mono text-[11px] tabular-nums text-muted-foreground'
            >
                <span className='inline-flex items-center gap-1'>
                    <LuClock3 className='size-3 opacity-60' aria-hidden='true' />
                    {formatRunTime(metrics.runTime)}
                </span>
            </td>
            <td
                role={cellRole}
                className='whitespace-nowrap px-3 py-1 text-right'
                onClick={(event) => event.stopPropagation()}
            >
                {item && (
                    <div className='inline-flex items-center justify-end gap-1'>
                        {item.canQuit && quitGate.visible && processActionSupported && suspended && (
                            <Button
                                type='button'
                                variant='outline'
                                size='sm'
                                disabled={actionDisabled}
                                title={quitGate.reason}
                                className='h-7 border-emerald-500/40 bg-emerald-500/15 px-2 text-[11px] text-emerald-300 hover:bg-emerald-500/25'
                                onClick={() => onRequestAction(toTaskTarget(item), 'resume', 'process')}
                            >
                                Resume
                                <span className='sr-only'>
                                    {' '}
                                    {item.name}, PID {item.pid}
                                </span>
                            </Button>
                        )}
                        {item.canQuit && quitGate.visible && !processActionSupported && (
                            <Button
                                type='button'
                                variant='outline'
                                size='sm'
                                disabled={actionDisabled}
                                title={quitGate.reason}
                                className='h-7 border-rose-500/35 bg-rose-500/10 px-2.5 text-[11px] text-rose-300 hover:border-rose-400/60 hover:bg-rose-500/20 hover:text-rose-200'
                                onClick={() => onRequestAction(toTaskTarget(item), 'forceQuit', 'process')}
                            >
                                Force quit
                                <span className='sr-only'>
                                    {' '}
                                    {item.name}, PID {item.pid}
                                </span>
                            </Button>
                        )}
                        {((item.canQuit && quitGate.visible && processActionSupported) ||
                            (local && showFileSupported)) && (
                            <Button
                                type='button'
                                variant='outline'
                                size='sm'
                                aria-label={`Actions for ${item.name}, PID ${item.pid}`}
                                aria-haspopup='menu'
                                className='h-7 border-[#353844] bg-[#1e2028] px-1.5 text-muted-foreground hover:bg-[#2a2d38] hover:text-foreground'
                                onClick={(event) => {
                                    const rect = event.currentTarget.getBoundingClientRect()
                                    onOpenMenu({
                                        rowKey: row.key,
                                        target: toTaskTarget(item),
                                        canQuit: item.canQuit && quitGate.visible && processActionSupported,
                                        suspended,
                                        top: Math.min(window.innerHeight - 280, rect.bottom + 4),
                                        left: Math.max(8, Math.min(window.innerWidth - 208, rect.right - 196)),
                                    })
                                }}
                            >
                                <LuEllipsis className='size-3.5' aria-hidden='true' />
                            </Button>
                        )}
                    </div>
                )}
            </td>
        </tr>
    )
}

export default function TaskTable({
    rows,
    viewMode,
    totalCount,
    truncated,
    maxProcessMem,
    sortBy,
    sortDir,
    selectedKey,
    standalone,
    local,
    platform,
    platformMeta,
    quitGate,
    processActionSupported,
    showFileSupported,
    actionDisabled,
    onToggleSort,
    onToggleSelect,
    onSelectKey,
    onToggleExpand,
    onSetExpanded,
    onRequestAction,
    onShowFile,
}: TaskTableProps) {
    const columns = buildColumns(platformMeta)
    const isTreeGrid = viewMode === 'apps' || viewMode === 'tree'
    const scrollRef = useRef<HTMLDivElement | null>(null)
    const [scrollTop, setScrollTop] = useState(0)
    const [viewportHeight, setViewportHeight] = useState(standalone ? 640 : 460)
    const [menu, setMenu] = useState<MenuAnchor | null>(null)

    useEffect(() => {
        if (!menu) return
        const close = () => setMenu(null)
        const onKey = (event: globalThis.KeyboardEvent) => {
            if (event.key === 'Escape') setMenu(null)
        }
        window.addEventListener('click', close)
        window.addEventListener('resize', close)
        window.addEventListener('keydown', onKey)
        return () => {
            window.removeEventListener('click', close)
            window.removeEventListener('resize', close)
            window.removeEventListener('keydown', onKey)
        }
    }, [menu])

    useEffect(() => {
        const element = scrollRef.current
        if (!element) return
        const measure = () => {
            if (element.clientHeight > 0) setViewportHeight(element.clientHeight)
        }
        measure()
        if (typeof ResizeObserver === 'undefined') return
        const observer = new ResizeObserver(measure)
        observer.observe(element)
        return () => observer.disconnect()
    }, [standalone])

    const windowRange = computeVirtualWindow({
        totalRows: rows.length,
        scrollTop,
        viewportHeight,
    })
    const visibleRows = windowRange.virtualized ? rows.slice(windowRange.startIndex, windowRange.endIndex) : rows

    function scrollRowIntoView(targetKey: string) {
        const container = scrollRef.current
        if (!container) return
        const idx = rows.findIndex((row) => row.key === targetKey)
        if (idx < 0) return
        const rowTop = idx * TASK_ROW_HEIGHT_PX
        const rowBottom = rowTop + TASK_ROW_HEIGHT_PX
        const headerOffset = 36
        const viewTop = container.scrollTop
        const viewBottom = viewTop + Math.max(TASK_ROW_HEIGHT_PX, container.clientHeight - headerOffset)
        if (rowTop < viewTop) {
            container.scrollTop = rowTop
            setScrollTop(rowTop)
        } else if (rowBottom > viewBottom) {
            const nextTop = Math.max(0, rowBottom - Math.max(TASK_ROW_HEIGHT_PX, container.clientHeight - headerOffset))
            container.scrollTop = nextTop
            setScrollTop(nextTop)
        }
    }

    function handleRowClick(row: TaskTableRow) {
        if (row.kind === 'app-group') {
            onSelectKey(row.key)
            onToggleExpand(row.key)
            return
        }
        onToggleSelect(row.key)
    }

    function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
        const target = event.target as HTMLElement | null
        const tag = target?.tagName
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
        if ((event.key === 'Enter' || event.key === ' ') && tag === 'BUTTON') return

        const action = resolveTreeKeyAction(rows, selectedKey, event.key)
        if (!action) return

        event.preventDefault()
        switch (action.type) {
            case 'select':
                onSelectKey(action.key)
                scrollRowIntoView(action.key)
                break
            case 'expand':
                onSetExpanded(action.key, true)
                break
            case 'collapse':
                onSetExpanded(action.key, false)
                break
            case 'toggle-expand':
                onToggleExpand(action.key)
                break
        }
    }

    const captionText = truncated ? `Showing ${rows.length} of ${totalCount} processes` : `${totalCount} processes`

    return (
        <div
            ref={scrollRef}
            onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
            onKeyDown={handleKeyDown}
            className={`overflow-auto rounded-lg border border-[#282a31] bg-[#111215] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/60 ${
                standalone ? 'flex-1 min-h-[260px]' : 'max-h-[460px]'
            }`}
            tabIndex={0}
            role='region'
            aria-label='Process list'
        >
            <table
                role={isTreeGrid ? 'treegrid' : undefined}
                aria-label={isTreeGrid ? (viewMode === 'apps' ? 'Processes by app' : 'Process tree') : undefined}
                className='w-full min-w-[1240px] table-fixed border-collapse text-left text-xs'
            >
                <caption className='sr-only'>{captionText}</caption>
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
                    <col className='w-[138px]' />
                </colgroup>
                <thead className='sticky top-0 z-10 border-b border-[#282a31] bg-[#17181d]/95 text-[11px] font-medium uppercase tracking-wider text-muted-foreground backdrop-blur'>
                    <tr role={isTreeGrid ? 'row' : undefined}>
                        {columns.map(([key, label, title]) => (
                            <th
                                key={key}
                                scope='col'
                                role={isTreeGrid ? 'columnheader' : undefined}
                                className='whitespace-nowrap px-3 py-2.5'
                                aria-sort={
                                    sortBy === key ? (sortDir === 'asc' ? 'ascending' : 'descending') : undefined
                                }
                            >
                                <button
                                    type='button'
                                    className='inline-flex items-center gap-1 transition-colors hover:text-foreground'
                                    title={title}
                                    onClick={() => onToggleSort(key)}
                                >
                                    <span>{label}</span>
                                    <LuArrowUpDown
                                        className={`size-3 ${sortBy === key ? 'text-primary' : 'opacity-45'}`}
                                        aria-hidden='true'
                                    />
                                </button>
                            </th>
                        ))}
                        <th
                            scope='col'
                            role={isTreeGrid ? 'columnheader' : undefined}
                            className='px-3 py-2.5 text-right'
                        >
                            <span className='sr-only'>Actions</span>
                        </th>
                    </tr>
                </thead>
                <tbody>
                    {windowRange.virtualized && windowRange.topSpacerPx > 0 && (
                        <tr aria-hidden='true' style={{ height: `${windowRange.topSpacerPx}px` }}>
                            <td colSpan={11} className='border-0 p-0' />
                        </tr>
                    )}
                    {visibleRows.map((row) => (
                        <TaskRow
                            key={row.key}
                            row={row}
                            isTreeGrid={isTreeGrid}
                            isSelected={selectedKey === row.key}
                            maxProcessMem={maxProcessMem}
                            local={local}
                            platformMeta={platformMeta}
                            quitGate={quitGate}
                            processActionSupported={processActionSupported}
                            showFileSupported={showFileSupported}
                            actionDisabled={actionDisabled}
                            onRowClick={handleRowClick}
                            onToggleExpand={onToggleExpand}
                            onRequestAction={onRequestAction}
                            onOpenMenu={(anchor) =>
                                setMenu((current) => (current?.rowKey === anchor.rowKey ? null : anchor))
                            }
                        />
                    ))}
                    {windowRange.virtualized && windowRange.bottomSpacerPx > 0 && (
                        <tr aria-hidden='true' style={{ height: `${windowRange.bottomSpacerPx}px` }}>
                            <td colSpan={11} className='border-0 p-0' />
                        </tr>
                    )}
                    {!rows.length && (
                        <tr role={isTreeGrid ? 'row' : undefined}>
                            <td
                                colSpan={11}
                                role={isTreeGrid ? 'gridcell' : undefined}
                                className='px-4 py-8 text-center text-muted-foreground'
                            >
                                No matching processes.
                            </td>
                        </tr>
                    )}
                </tbody>
            </table>
            {menu &&
                typeof document !== 'undefined' &&
                createPortal(
                    <div
                        role='menu'
                        aria-label={`Actions for ${menu.target.name}`}
                        className='fixed z-50 w-48 rounded-lg border border-[#343744] bg-[#181a20] p-1 text-xs shadow-2xl'
                        style={{ top: `${menu.top}px`, left: `${menu.left}px` }}
                        onClick={(event) => event.stopPropagation()}
                    >
                        {menu.canQuit && (
                            <>
                                <button
                                    type='button'
                                    role='menuitem'
                                    disabled={actionDisabled}
                                    onClick={() => {
                                        const t = menu.target
                                        setMenu(null)
                                        onRequestAction(t, 'quit', 'process')
                                    }}
                                    className='flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-foreground hover:bg-[#252832] disabled:opacity-50'
                                >
                                    Quit
                                </button>
                                <button
                                    type='button'
                                    role='menuitem'
                                    disabled={actionDisabled}
                                    onClick={() => {
                                        const t = menu.target
                                        setMenu(null)
                                        onRequestAction(t, 'forceQuit', 'process')
                                    }}
                                    className='flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-rose-300 hover:bg-rose-500/15 disabled:opacity-50'
                                >
                                    Force quit
                                </button>
                                <div className='my-1 border-t border-[#282b36]' />
                                <button
                                    type='button'
                                    role='menuitem'
                                    disabled={actionDisabled}
                                    onClick={() => {
                                        const t = menu.target
                                        setMenu(null)
                                        onRequestAction(t, 'quit', 'tree')
                                    }}
                                    className='flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-foreground hover:bg-[#252832] disabled:opacity-50'
                                >
                                    Quit tree
                                </button>
                                <button
                                    type='button'
                                    role='menuitem'
                                    disabled={actionDisabled}
                                    onClick={() => {
                                        const t = menu.target
                                        setMenu(null)
                                        onRequestAction(t, 'forceQuit', 'tree')
                                    }}
                                    className='flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-rose-300 hover:bg-rose-500/15 disabled:opacity-50'
                                >
                                    Force quit tree
                                </button>
                                <div className='my-1 border-t border-[#282b36]' />
                                {menu.suspended ? (
                                    <button
                                        type='button'
                                        role='menuitem'
                                        disabled={actionDisabled}
                                        onClick={() => {
                                            const t = menu.target
                                            setMenu(null)
                                            onRequestAction(t, 'resume', 'process')
                                        }}
                                        className='flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-emerald-300 hover:bg-emerald-500/15 disabled:opacity-50'
                                    >
                                        <LuPlay className='size-3.5' aria-hidden='true' />
                                        Resume
                                    </button>
                                ) : (
                                    <button
                                        type='button'
                                        role='menuitem'
                                        disabled={actionDisabled}
                                        onClick={() => {
                                            const t = menu.target
                                            setMenu(null)
                                            onRequestAction(t, 'suspend', 'process')
                                        }}
                                        className='flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-amber-200 hover:bg-amber-500/15 disabled:opacity-50'
                                    >
                                        <LuPause className='size-3.5' aria-hidden='true' />
                                        Suspend
                                    </button>
                                )}
                                <div className='my-1 border-t border-[#282b36]' />
                                <div className='px-2.5 py-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground'>
                                    Priority
                                </div>
                                {PRIORITY_OPTIONS.map((opt) => (
                                    <button
                                        key={opt.value}
                                        type='button'
                                        role='menuitem'
                                        disabled={actionDisabled}
                                        onClick={() => {
                                            const t = menu.target
                                            setMenu(null)
                                            onRequestAction(t, 'setPriority', 'process', opt.value)
                                        }}
                                        className='flex w-full items-center gap-2 rounded-md px-2.5 py-1 text-left text-foreground hover:bg-[#252832] disabled:opacity-50'
                                    >
                                        {opt.label}
                                    </button>
                                ))}
                            </>
                        )}
                        {local && showFileSupported && (
                            <>
                                {menu.canQuit && <div className='my-1 border-t border-[#282b36]' />}
                                <button
                                    type='button'
                                    role='menuitem'
                                    onClick={() => {
                                        const t = menu.target
                                        setMenu(null)
                                        onShowFile(t.pid, t.started)
                                    }}
                                    className='flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-foreground hover:bg-[#252832]'
                                >
                                    <LuFolderOpen className='size-3.5' aria-hidden='true' />
                                    {getShowFileLabel(platform)}
                                </button>
                            </>
                        )}
                    </div>,
                    document.body,
                )}
        </div>
    )
}
