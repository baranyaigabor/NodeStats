'use client'

import { LuAppWindow, LuArrowUpDown, LuClock3, LuCpu } from 'react-icons/lu'
import type { CapabilityGate, MonitorTaskProcess } from '@fullstack-starter/shared'
import { Button } from '@/components/ui/button'
import { fmt } from '../data'
import ProcessTransfer from './ProcessTransfer'
import {
    cpuHeatColor,
    formatRunTime,
    hashTone,
    memorySharePercent,
    processDisplayName,
    processKey,
    processSubtitle,
    statusStyles,
    toTaskTarget,
    type SortDir,
    type SortKey,
    type TaskPlatformMeta,
    type TaskTarget,
} from './task-model'

export interface TaskTableProps {
    processes: readonly MonitorTaskProcess[]
    maxProcessMem: number
    sortBy: SortKey
    sortDir: SortDir
    selectedKey: string | null
    standalone: boolean
    platformMeta: TaskPlatformMeta
    quitGate: CapabilityGate
    actionDisabled: boolean
    onToggleSort: (column: SortKey) => void
    onToggleSelect: (key: string) => void
    onRequestForceQuit: (target: TaskTarget) => void
}

interface TaskRowProps {
    item: MonitorTaskProcess
    isSelected: boolean
    maxProcessMem: number
    platformMeta: TaskPlatformMeta
    quitGate: CapabilityGate
    actionDisabled: boolean
    onToggleSelect: (key: string) => void
    onRequestForceQuit: (target: TaskTarget) => void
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

function TaskRow({
    item,
    isSelected,
    maxProcessMem,
    platformMeta,
    quitGate,
    actionDisabled,
    onToggleSelect,
    onRequestForceQuit,
}: TaskRowProps) {
    const key = processKey(item)
    const displayName = processDisplayName(item)
    const subtitle = processSubtitle(item)
    const cpuHeat = cpuHeatColor(item.cpu)
    const memShare = memorySharePercent(item, maxProcessMem)
    const tone = hashTone(displayName)
    const Icon = item.appName || item.canQuit ? LuAppWindow : LuCpu

    return (
        <tr
            onClick={() => onToggleSelect(key)}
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
                        <div className='truncate font-medium text-foreground' title={displayName}>
                            {displayName}
                        </div>
                        {subtitle && (
                            <div className='truncate font-mono text-[10px] text-muted-foreground' title={subtitle}>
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
                            statusStyles[item.status] ?? 'border-[#343640] bg-[#1e2026] text-muted-foreground'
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
                        className={item.user === 'root' || item.user === 'SYSTEM' ? 'text-amber-300' : 'text-slate-300'}
                        title={item.user}
                    >
                        {item.user}
                    </span>
                ) : (
                    <span className='text-muted-foreground'>—</span>
                )}
            </td>
            <td className='whitespace-nowrap px-3 py-2 font-mono tabular-nums text-muted-foreground'>{item.pid}</td>
            <td className='min-w-28 px-3 py-2'>
                <div className='flex items-center justify-between gap-2 font-mono tabular-nums'>
                    <span className={`font-medium ${cpuHeat.text}`}>{fmt(item.cpu, '%')}</span>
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
                        <span className='text-[10px] text-sky-300'>{item.memoryPercent.toFixed(1)}%</span>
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
                <span title={item.gpuPercent == null ? 'Unavailable' : undefined}>{fmt(item.gpuPercent, '%')}</span>
            </td>
            <td className='whitespace-nowrap px-3 py-2 font-mono text-[11px] tabular-nums'>
                <ProcessTransfer
                    received={item.networkReceivedPerSec}
                    sent={item.networkSentPerSec}
                    labels={platformMeta.networkLabels}
                    unit='B/s'
                />
            </td>
            <td className='whitespace-nowrap px-3 py-2 font-mono text-[11px] tabular-nums'>
                <ProcessTransfer
                    received={item.diskRead}
                    sent={item.diskWritten}
                    labels={platformMeta.ioLabels}
                    unit='B'
                />
            </td>
            <td className='whitespace-nowrap px-3 py-2 font-mono text-[11px] tabular-nums text-muted-foreground'>
                <span className='inline-flex items-center gap-1'>
                    <LuClock3 className='size-3 opacity-60' aria-hidden='true' />
                    {formatRunTime(item.runTime)}
                </span>
            </td>
            <td className='whitespace-nowrap px-3 py-2 text-right' onClick={(event) => event.stopPropagation()}>
                {item.canQuit && quitGate.visible && (
                    <Button
                        type='button'
                        variant='outline'
                        size='sm'
                        disabled={actionDisabled}
                        title={quitGate.reason}
                        className='h-7 border-rose-500/35 bg-rose-500/10 px-2.5 text-[11px] text-rose-300 hover:border-rose-400/60 hover:bg-rose-500/20 hover:text-rose-200'
                        onClick={() => onRequestForceQuit(toTaskTarget(item))}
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
}

export default function TaskTable({
    processes,
    maxProcessMem,
    sortBy,
    sortDir,
    selectedKey,
    standalone,
    platformMeta,
    quitGate,
    actionDisabled,
    onToggleSort,
    onToggleSelect,
    onRequestForceQuit,
}: TaskTableProps) {
    const columns = buildColumns(platformMeta)

    return (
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
                        {columns.map(([key, label, title]) => (
                            <th
                                key={key}
                                scope='col'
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
                        <th scope='col' className='px-3 py-2.5 text-right'>
                            <span className='sr-only'>Actions</span>
                        </th>
                    </tr>
                </thead>
                <tbody>
                    {processes.map((item) => {
                        const key = processKey(item)
                        return (
                            <TaskRow
                                key={key}
                                item={item}
                                isSelected={selectedKey === key}
                                maxProcessMem={maxProcessMem}
                                platformMeta={platformMeta}
                                quitGate={quitGate}
                                actionDisabled={actionDisabled}
                                onToggleSelect={onToggleSelect}
                                onRequestForceQuit={onRequestForceQuit}
                            />
                        )
                    })}
                    {!processes.length && (
                        <tr>
                            <td colSpan={11} className='px-4 py-8 text-center text-muted-foreground'>
                                No matching processes.
                            </td>
                        </tr>
                    )}
                </tbody>
            </table>
        </div>
    )
}
