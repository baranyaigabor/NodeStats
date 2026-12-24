'use client'

import { LuCheck, LuCopy, LuFolderOpen, LuPause, LuPlay, LuTerminal, LuX } from 'react-icons/lu'
import type {
    CapabilityGate,
    MonitorProcessActionKind,
    MonitorProcessActionScope,
    MonitorProcessPriority,
    MonitorTaskProcess,
} from '@fullstack-starter/shared'
import { Button } from '@/components/ui/button'
import { fmt } from '../data'
import ProcessTransfer from './ProcessTransfer'
import TaskLiveChart from './TaskLiveChart'
import type { ProcessHistorySample } from './task-live-history'
import {
    PRIORITY_OPTIONS,
    formatRunTime,
    getShowFileLabel,
    isSuspendedProcess,
    processDisplayName,
    toTaskTarget,
    type CopiedField,
    type TaskPlatformMeta,
    type TaskTarget,
} from './task-model'

export interface TaskDetailsPanelProps {
    item: MonitorTaskProcess
    platform?: string
    local: boolean
    platformMeta: TaskPlatformMeta
    quitGate: CapabilityGate
    processActionSupported: boolean
    showFileSupported: boolean
    actionDisabled: boolean
    copiedField: CopiedField | null
    liveSamples?: readonly ProcessHistorySample[]
    onCopy: (field: CopiedField, value: string) => void
    onRequestAction: (
        target: TaskTarget,
        action: MonitorProcessActionKind,
        scope: MonitorProcessActionScope,
        priority?: MonitorProcessPriority,
    ) => void
    onShowFile: (pid: number, started: string) => void
    onClose: () => void
}

export default function TaskDetailsPanel({
    item,
    platform,
    local,
    platformMeta,
    quitGate,
    processActionSupported,
    showFileSupported,
    actionDisabled,
    copiedField,
    liveSamples = [],
    onCopy,
    onRequestAction,
    onShowFile,
    onClose,
}: TaskDetailsPanelProps) {
    const suspended = isSuspendedProcess(item)
    const target = toTaskTarget(item)
    return (
        <aside
            className='rounded-xl border border-[#30333d] bg-[#181a20] p-3.5 text-xs'
            aria-label='Selected process details'
        >
            <div className='flex flex-wrap items-center justify-between gap-2 border-b border-[#272932] pb-2.5'>
                <div className='flex min-w-0 items-center gap-2'>
                    <LuTerminal className='size-4 shrink-0 text-primary' aria-hidden='true' />
                    <strong className='truncate text-sm font-semibold text-foreground'>
                        {processDisplayName(item)}
                    </strong>
                    {item.appName && item.appName !== item.name && (
                        <span className='rounded bg-[#24262e] px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground'>
                            {item.name}
                        </span>
                    )}
                    <span className='rounded bg-[#24262e] px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground'>
                        PID {item.pid}
                    </span>
                    {item.parentPid != null && (
                        <span className='rounded bg-[#24262e] px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground'>
                            PPID {item.parentPid}
                        </span>
                    )}
                </div>
                <div className='flex flex-wrap items-center gap-1.5'>
                    {local && showFileSupported && (
                        <Button
                            type='button'
                            variant='outline'
                            size='sm'
                            className='h-7 border-[#353844] bg-[#20222a] px-2.5 text-[11px] text-foreground hover:bg-[#2a2d38]'
                            onClick={() => onShowFile(item.pid, item.started)}
                        >
                            <LuFolderOpen className='mr-1 size-3' aria-hidden='true' />
                            {getShowFileLabel(platform)}
                        </Button>
                    )}
                    {item.canQuit && quitGate.visible && processActionSupported && (
                        <>
                            {suspended ? (
                                <Button
                                    type='button'
                                    variant='outline'
                                    size='sm'
                                    disabled={actionDisabled}
                                    title={quitGate.reason}
                                    className='h-7 border-emerald-500/40 bg-emerald-500/15 px-2.5 text-[11px] text-emerald-300 hover:bg-emerald-500/25'
                                    onClick={() => onRequestAction(target, 'resume', 'process')}
                                >
                                    <LuPlay className='mr-1 size-3' aria-hidden='true' />
                                    Resume
                                </Button>
                            ) : (
                                <Button
                                    type='button'
                                    variant='outline'
                                    size='sm'
                                    disabled={actionDisabled}
                                    title={quitGate.reason}
                                    className='h-7 border-amber-500/35 bg-amber-500/10 px-2.5 text-[11px] text-amber-200 hover:bg-amber-500/20'
                                    onClick={() => onRequestAction(target, 'suspend', 'process')}
                                >
                                    <LuPause className='mr-1 size-3' aria-hidden='true' />
                                    Suspend
                                </Button>
                            )}
                            <label className='sr-only' htmlFor={`task-priority-${item.pid}`}>
                                Set priority
                            </label>
                            <select
                                id={`task-priority-${item.pid}`}
                                aria-label='Set priority'
                                disabled={actionDisabled}
                                title={quitGate.reason ?? 'Set process priority'}
                                defaultValue=''
                                onChange={(event) => {
                                    const value = event.target.value as MonitorProcessPriority | ''
                                    event.target.value = ''
                                    if (value) onRequestAction(target, 'setPriority', 'process', value)
                                }}
                                className='h-7 rounded-md border border-[#353844] bg-[#20222a] px-2 text-[11px] text-foreground disabled:opacity-50'
                            >
                                <option value=''>Priority…</option>
                                {PRIORITY_OPTIONS.map((opt) => (
                                    <option key={opt.value} value={opt.value}>
                                        {opt.label}
                                    </option>
                                ))}
                            </select>
                            <Button
                                type='button'
                                variant='outline'
                                size='sm'
                                disabled={actionDisabled}
                                title={quitGate.reason}
                                className='h-7 border-[#3d404c] bg-[#22242c] px-2.5 text-[11px] text-foreground hover:bg-[#2c2f3a]'
                                onClick={() => onRequestAction(target, 'quit', 'process')}
                            >
                                Quit
                            </Button>
                            <Button
                                type='button'
                                variant='outline'
                                size='sm'
                                disabled={actionDisabled}
                                title={quitGate.reason}
                                className='h-7 border-[#3d404c] bg-[#22242c] px-2.5 text-[11px] text-foreground hover:bg-[#2c2f3a]'
                                onClick={() => onRequestAction(target, 'quit', 'tree')}
                            >
                                Quit tree
                            </Button>
                            <Button
                                type='button'
                                variant='outline'
                                size='sm'
                                disabled={actionDisabled}
                                title={quitGate.reason}
                                className='h-7 border-rose-500/35 bg-rose-500/10 px-2.5 text-[11px] text-rose-300 hover:border-rose-400/60 hover:bg-rose-500/20'
                                onClick={() => onRequestAction(target, 'forceQuit', 'tree')}
                            >
                                Force quit tree
                            </Button>
                        </>
                    )}
                    {item.canQuit && quitGate.visible && (
                        <Button
                            type='button'
                            variant='outline'
                            size='sm'
                            disabled={actionDisabled}
                            title={quitGate.reason}
                            className='h-7 border-rose-500/35 bg-rose-500/10 px-2.5 text-[11px] text-rose-300 hover:border-rose-400/60 hover:bg-rose-500/20'
                            onClick={() => onRequestAction(target, 'forceQuit', 'process')}
                        >
                            Force quit
                        </Button>
                    )}
                    <button
                        type='button'
                        aria-label='Close process details'
                        className='rounded-md p-1 text-muted-foreground transition-colors hover:bg-[#252730] hover:text-foreground'
                        onClick={onClose}
                    >
                        <LuX className='size-4' aria-hidden='true' />
                    </button>
                </div>
            </div>

            <div className='mt-3 grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4'>
                <div className='rounded-lg border border-[#272932] bg-[#121317] p-2.5'>
                    <div className='text-[11px] text-muted-foreground'>Owner & State</div>
                    <div className='mt-1 font-mono text-foreground'>
                        {item.user || 'Unknown'} · {item.status || 'Unknown'}
                    </div>
                </div>
                <div className='rounded-lg border border-[#272932] bg-[#121317] p-2.5'>
                    <div className='text-[11px] text-muted-foreground'>CPU & Uptime</div>
                    <div className='mt-1 font-mono text-foreground'>
                        {fmt(item.cpu, '%')} · {formatRunTime(item.runTime)}
                    </div>
                </div>
                <div className='rounded-lg border border-[#272932] bg-[#121317] p-2.5'>
                    <div className='text-[11px] text-muted-foreground'>Memory (RSS / Virtual)</div>
                    <div className='mt-1 font-mono text-foreground'>
                        {fmt(item.memory, 'B')} / {fmt(item.virtualMemory, 'B')}
                    </div>
                </div>
                <div className='rounded-lg border border-[#272932] bg-[#121317] p-2.5'>
                    <div className='text-[11px] text-muted-foreground'>Total {platformMeta.ioLabel}</div>
                    <div className='mt-1 font-mono text-foreground'>
                        <ProcessTransfer
                            received={item.totalDiskRead}
                            sent={item.totalDiskWritten}
                            labels={platformMeta.ioLabels}
                            unit='B'
                        />
                    </div>
                </div>
            </div>

            <TaskLiveChart samples={liveSamples} processName={processDisplayName(item)} />

            {(item.exe || item.command) && (
                <div className='mt-2.5 grid gap-2'>
                    {item.exe && (
                        <div className='flex items-center justify-between gap-2 rounded-lg border border-[#272932] bg-[#121317] px-2.5 py-1.5'>
                            <div className='min-w-0'>
                                <span className='mr-2 text-[10px] uppercase tracking-wider text-muted-foreground'>
                                    Executable
                                </span>
                                <code className='break-all font-mono text-[11px] text-slate-200'>{item.exe}</code>
                            </div>
                            <button
                                type='button'
                                className='shrink-0 rounded p-1 text-muted-foreground hover:bg-[#23252d] hover:text-foreground'
                                aria-label='Copy executable path'
                                onClick={() => onCopy('exe', item.exe!)}
                            >
                                {copiedField === 'exe' ? (
                                    <LuCheck className='size-3.5 text-emerald-400' aria-hidden='true' />
                                ) : (
                                    <LuCopy className='size-3.5' aria-hidden='true' />
                                )}
                            </button>
                        </div>
                    )}
                    {item.command && (
                        <div className='flex items-center justify-between gap-2 rounded-lg border border-[#272932] bg-[#121317] px-2.5 py-1.5'>
                            <div className='min-w-0'>
                                <span className='mr-2 text-[10px] uppercase tracking-wider text-muted-foreground'>
                                    Command
                                </span>
                                <code className='break-all font-mono text-[11px] text-slate-300'>{item.command}</code>
                            </div>
                            <button
                                type='button'
                                className='shrink-0 rounded p-1 text-muted-foreground hover:bg-[#23252d] hover:text-foreground'
                                aria-label='Copy command line'
                                onClick={() => onCopy('command', item.command!)}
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
    )
}
