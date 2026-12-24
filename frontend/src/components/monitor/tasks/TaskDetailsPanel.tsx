'use client'

import { useEffect, useState } from 'react'
import {
    LuBell,
    LuBox,
    LuCheck,
    LuCopy,
    LuExternalLink,
    LuFileText,
    LuFolderOpen,
    LuNetwork,
    LuServer,
    LuTerminal,
    LuX,
} from 'react-icons/lu'
import { LuPause, LuPlay } from 'react-icons/lu'
import type {
    CapabilityGate,
    MonitorProcessActionKind,
    MonitorProcessActionScope,
    MonitorProcessPriority,
    MonitorTaskProcess,
    ProcessDetailField,
    ProcessDetailReason,
    ProcessDetails,
    ProcessDetailsJob,
    ProcessService,
} from '@fullstack-starter/shared'
import { Button } from '@/components/ui/button'
import { desktopPlatform } from '@/lib/native/desktop'
import { fmt, monitor } from '../data'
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

/** Refresh interval for on-demand process details while the panel remains open. */
export const PROCESS_DETAILS_REFRESH_MS = 5_000
const DETAILS_POLL_INTERVAL_MS = 250
const DETAILS_MAX_POLLS = 40

/** Human-readable explanation for an unavailable detail field reason. */
export function formatDetailReason(reason: ProcessDetailReason): string {
    switch (reason) {
        case 'permission':
            return 'Permission denied'
        case 'unsupported':
            return 'Not supported on this platform'
        case 'gone':
            return 'Process exited'
    }
}

/** Builds a link to the container's workload page on the host dashboard when known. */
export function containerWorkloadHref(nodeId: string | undefined, target: string | undefined): string | null {
    if (!nodeId || !target) return null
    return `/?node=${encodeURIComponent(nodeId)}&view=overview&workload=${encodeURIComponent(target)}`
}

function formatServiceManager(manager: ProcessService['manager']): string {
    switch (manager) {
        case 'launchd':
            return 'launchd'
        case 'systemd':
            return 'systemd'
        case 'windowsServices':
            return 'Windows service'
    }
}

function isPendingJob(state: ProcessDetailsJob['state']): boolean {
    return state === 'queued' || state === 'sent' || state === 'acked' || state === 'running'
}

function DetailReasonBadge({ reason, hint }: { reason: ProcessDetailReason; hint?: string }) {
    return (
        <span className='text-muted-foreground' title={hint}>
            {formatDetailReason(reason)}
        </span>
    )
}

function renderField<T>(field: ProcessDetailField<T>, render: (value: T) => React.ReactNode, reasonHint?: string) {
    return field.ok ? render(field.value) : <DetailReasonBadge reason={field.reason} hint={reasonHint} />
}

export interface TaskDetailsPanelProps {
    item: MonitorTaskProcess
    nodeId?: string
    endpoint?: string
    platform?: string
    local: boolean
    platformMeta: TaskPlatformMeta
    quitGate: CapabilityGate
    processActionSupported: boolean
    processDetailsSupported?: boolean
    showFileSupported: boolean
    actionDisabled: boolean
    copiedField: CopiedField | null
    liveSamples?: readonly ProcessHistorySample[]
    detailsRefreshMs?: number
    /** Opens a process alert rule for this process. The button is hidden when the caller does not pass it. */
    onCreateAlert?: () => void
    /** Why the alert cannot be created now, such as a local-only desktop without an account. Disables the button. */
    createAlertDisabledReason?: string | null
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
    nodeId,
    endpoint,
    platform,
    local,
    platformMeta,
    quitGate,
    processActionSupported,
    processDetailsSupported = false,
    showFileSupported,
    actionDisabled,
    copiedField,
    liveSamples = [],
    detailsRefreshMs = PROCESS_DETAILS_REFRESH_MS,
    onCreateAlert,
    createAlertDisabledReason = null,
    onCopy,
    onRequestAction,
    onShowFile,
    onClose,
}: TaskDetailsPanelProps) {
    const suspended = isSuspendedProcess(item)
    const target = toTaskTarget(item)
    const [detailsState, setDetailsState] = useState<{
        key: string
        details: ProcessDetails | null
        error: string
        loading: boolean
    }>()
    const itemKey = `${item.pid}:${item.started}`

    useEffect(() => {
        if (!processDetailsSupported) return
        if (!local && !endpoint) return

        const controller = new AbortController()
        let cancelled = false
        let timer: ReturnType<typeof setTimeout> | undefined

        const wait = (ms: number) =>
            new Promise<void>((resolve) => {
                const timeout = setTimeout(resolve, ms)
                controller.signal.addEventListener(
                    'abort',
                    () => {
                        clearTimeout(timeout)
                        resolve()
                    },
                    { once: true },
                )
            })

        async function loadOnce(): Promise<ProcessDetails | null> {
            if (local) {
                const desktop = desktopPlatform()
                if (!desktop?.localProcessDetails) return null
                return desktop.localProcessDetails(item.pid, item.started)
            }
            const submitted = await monitor<ProcessDetailsJob>(
                `${endpoint}/details`,
                'POST',
                { pid: item.pid, started: item.started },
                controller.signal,
            )
            let job = submitted
            let attempts = 0
            while (isPendingJob(job.state) && attempts < DETAILS_MAX_POLLS && !cancelled) {
                attempts += 1
                await wait(DETAILS_POLL_INTERVAL_MS)
                if (cancelled) return null
                job = await monitor<ProcessDetailsJob>(
                    `${endpoint}/details/${job.id}`,
                    'GET',
                    undefined,
                    controller.signal,
                )
            }
            if (job.state === 'succeeded' && job.details) return job.details
            if (job.failureCode === 'policyDenied') {
                throw new Error('Process details are denied by host policy.')
            }
            return null
        }

        async function loop() {
            setDetailsState((prev) =>
                prev?.key === itemKey
                    ? { ...prev, loading: true }
                    : { key: itemKey, details: null, error: '', loading: true },
            )
            try {
                const next = await loadOnce()
                if (!cancelled) {
                    setDetailsState({
                        key: itemKey,
                        details: next,
                        error: next ? '' : 'Process details are currently unavailable.',
                        loading: false,
                    })
                }
            } catch (e) {
                if (!cancelled) {
                    setDetailsState({
                        key: itemKey,
                        details: null,
                        error: e instanceof Error ? e.message : 'Could not load process details.',
                        loading: false,
                    })
                }
            }
            if (!cancelled) {
                timer = setTimeout(() => void loop(), detailsRefreshMs)
            }
        }

        void loop()

        return () => {
            cancelled = true
            if (timer) clearTimeout(timer)
            controller.abort()
        }
    }, [detailsRefreshMs, endpoint, item.pid, item.started, itemKey, local, processDetailsSupported])

    const activeDetails = detailsState?.key === itemKey ? detailsState.details : null
    const detailsError = detailsState?.key === itemKey ? detailsState.error : ''
    const detailsLoading = detailsState?.key === itemKey ? detailsState.loading : processDetailsSupported

    const exeField = activeDetails?.exe
    const commandField = activeDetails?.command
    const exeText = exeField?.ok ? exeField.value : item.exe
    const commandText = commandField?.ok ? commandField.value : item.command
    const showExeRow = Boolean(exeText || (exeField && !exeField.ok))
    const showCommandRow = Boolean(commandText || (commandField && !commandField.ok))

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
                    {onCreateAlert && (
                        <Button
                            type='button'
                            variant='outline'
                            size='sm'
                            disabled={Boolean(createAlertDisabledReason)}
                            title={createAlertDisabledReason ?? 'Create a process alert rule for this process'}
                            className='h-7 border-[#353844] bg-[#20222a] px-2.5 text-[11px] text-foreground hover:bg-[#2a2d38]'
                            onClick={onCreateAlert}
                        >
                            <LuBell className='mr-1 size-3' aria-hidden='true' />
                            Create alert
                        </Button>
                    )}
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

            {onCreateAlert && createAlertDisabledReason && (
                <p className='mt-2 text-[11px] text-muted-foreground'>{createAlertDisabledReason}</p>
            )}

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

            {processDetailsSupported && (
                <section className='mt-2.5 grid gap-2.5' aria-label='On-demand process details'>
                    {detailsError && !activeDetails && (
                        <div className='rounded-lg border border-[#272932] bg-[#121317] px-2.5 py-2 text-muted-foreground'>
                            {detailsLoading ? 'Loading process details…' : detailsError}
                        </div>
                    )}

                    {activeDetails && (
                        <>
                            <div className='grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4'>
                                <div className='rounded-lg border border-[#272932] bg-[#121317] p-2.5'>
                                    <div className='text-[11px] text-muted-foreground'>Threads & Priority</div>
                                    <div className='mt-1 font-mono text-foreground'>
                                        {renderField(activeDetails.threads, (v) => `${v} threads`)} ·{' '}
                                        {renderField(activeDetails.priority, (v) =>
                                            platform === 'windows' || platform === 'win32' ? `Class ${v}` : `Nice ${v}`,
                                        )}
                                    </div>
                                </div>
                                <div className='rounded-lg border border-[#272932] bg-[#121317] p-2.5'>
                                    <div className='flex items-center gap-1 text-[11px] text-muted-foreground'>
                                        <LuFileText className='size-3' aria-hidden='true' />
                                        Open files
                                    </div>
                                    <div className='mt-1 font-mono text-foreground'>
                                        {renderField(activeDetails.openFiles, (files) => (
                                            <>
                                                {files.count}
                                                {!local && (
                                                    <span className='ml-1.5 font-sans text-[10px] text-muted-foreground'>
                                                        (count only)
                                                    </span>
                                                )}
                                                {local && files.pathsSupported === false && (
                                                    <span className='ml-1.5 font-sans text-[10px] text-muted-foreground'>
                                                        (handles only)
                                                    </span>
                                                )}
                                            </>
                                        ))}
                                    </div>
                                </div>
                                <div className='rounded-lg border border-[#272932] bg-[#121317] p-2.5'>
                                    <div className='flex items-center gap-1 text-[11px] text-muted-foreground'>
                                        <LuServer className='size-3' aria-hidden='true' />
                                        Service
                                    </div>
                                    <div className='mt-1 font-mono text-foreground'>
                                        {renderField(activeDetails.service, (svc) =>
                                            svc ? (
                                                <span title={formatServiceManager(svc.manager)}>
                                                    {svc.name}{' '}
                                                    <span className='font-sans text-[10px] text-muted-foreground'>
                                                        ({formatServiceManager(svc.manager)})
                                                    </span>
                                                </span>
                                            ) : (
                                                <span className='font-sans text-muted-foreground'>None</span>
                                            ),
                                        )}
                                    </div>
                                </div>
                                <div className='rounded-lg border border-[#272932] bg-[#121317] p-2.5'>
                                    <div className='flex items-center gap-1 text-[11px] text-muted-foreground'>
                                        <LuBox className='size-3' aria-hidden='true' />
                                        Container
                                    </div>
                                    <div className='mt-1 font-mono text-foreground'>
                                        {renderField(activeDetails.container, (container) => {
                                            if (!container) {
                                                return <span className='font-sans text-muted-foreground'>None</span>
                                            }
                                            const href = containerWorkloadHref(nodeId, container.target)
                                            return (
                                                <span className='inline-flex flex-wrap items-center gap-1.5'>
                                                    <span>
                                                        {container.runtime} · {container.id.slice(0, 12)}
                                                    </span>
                                                    {href && (
                                                        <a
                                                            href={href}
                                                            className='inline-flex items-center gap-0.5 font-sans text-[10px] text-primary hover:underline'
                                                        >
                                                            Workload
                                                            <LuExternalLink className='size-2.5' aria-hidden='true' />
                                                        </a>
                                                    )}
                                                </span>
                                            )
                                        })}
                                    </div>
                                </div>
                            </div>

                            <div className='rounded-lg border border-[#272932] bg-[#121317] p-2.5'>
                                <div className='flex items-center justify-between gap-2 text-[11px] text-muted-foreground'>
                                    <span className='flex items-center gap-1'>
                                        <LuNetwork className='size-3' aria-hidden='true' />
                                        Ports & connections
                                    </span>
                                    {activeDetails.ports.ok && (
                                        <span className='font-mono text-foreground'>
                                            {activeDetails.ports.value.connectionCount} sockets
                                        </span>
                                    )}
                                </div>
                                <div className='mt-1.5'>
                                    {renderField(
                                        activeDetails.ports,
                                        (info) =>
                                            info.ports.length === 0 ? (
                                                <span className='text-muted-foreground'>No open TCP/UDP sockets</span>
                                            ) : (
                                                <div className='max-h-32 overflow-auto font-mono text-[11px] text-slate-300'>
                                                    {info.ports.map((entry, idx) => (
                                                        <div
                                                            key={`${entry.protocol}-${entry.localAddress}-${entry.localPort}-${entry.remoteAddress ?? ''}-${entry.remotePort ?? ''}-${idx}`}
                                                            className='flex flex-wrap items-center gap-x-2 py-0.5'
                                                        >
                                                            <span className='uppercase text-muted-foreground'>
                                                                {entry.protocol}
                                                            </span>
                                                            <span>
                                                                {entry.localAddress}:{entry.localPort}
                                                            </span>
                                                            {entry.remoteAddress && entry.remotePort != null && (
                                                                <span className='text-muted-foreground'>
                                                                    → {entry.remoteAddress}:{entry.remotePort}
                                                                </span>
                                                            )}
                                                            {entry.state && (
                                                                <span className='rounded bg-[#24262e] px-1 text-[10px] text-slate-300'>
                                                                    {entry.state}
                                                                </span>
                                                            )}
                                                        </div>
                                                    ))}
                                                    {info.truncated && (
                                                        <div className='pt-1 font-sans text-[10px] text-muted-foreground'>
                                                            Showing first {info.ports.length} sockets.
                                                        </div>
                                                    )}
                                                </div>
                                            ),
                                        'Requires host access and network inventory permission on remote nodes.',
                                    )}
                                </div>
                            </div>

                            {local && activeDetails.openFiles.ok && activeDetails.openFiles.value.paths && (
                                <details className='rounded-lg border border-[#272932] bg-[#121317] p-2.5'>
                                    <summary className='cursor-pointer text-[11px] text-muted-foreground'>
                                        Open file paths ({activeDetails.openFiles.value.paths.length}
                                        {activeDetails.openFiles.value.pathsTruncated ? ' shown, first 50' : ''})
                                    </summary>
                                    {activeDetails.openFiles.value.paths.length === 0 ? (
                                        <p className='mt-1.5 text-muted-foreground'>No open file paths reported.</p>
                                    ) : (
                                        <ul className='mt-1.5 max-h-36 space-y-0.5 overflow-auto font-mono text-[11px] text-slate-300'>
                                            {activeDetails.openFiles.value.paths.map((filePath, idx) => (
                                                <li key={`${filePath}-${idx}`} className='break-all'>
                                                    {filePath}
                                                </li>
                                            ))}
                                        </ul>
                                    )}
                                </details>
                            )}
                        </>
                    )}
                </section>
            )}

            <TaskLiveChart samples={liveSamples} processName={processDisplayName(item)} />

            {(showExeRow || showCommandRow) && (
                <div className='mt-2.5 grid gap-2'>
                    {showExeRow && (
                        <div className='flex items-center justify-between gap-2 rounded-lg border border-[#272932] bg-[#121317] px-2.5 py-1.5'>
                            <div className='min-w-0'>
                                <span className='mr-2 text-[10px] uppercase tracking-wider text-muted-foreground'>
                                    Executable
                                </span>
                                {exeText ? (
                                    <code className='break-all font-mono text-[11px] text-slate-200'>{exeText}</code>
                                ) : (
                                    exeField && !exeField.ok && <DetailReasonBadge reason={exeField.reason} />
                                )}
                            </div>
                            {exeText && (
                                <button
                                    type='button'
                                    className='shrink-0 rounded p-1 text-muted-foreground hover:bg-[#23252d] hover:text-foreground'
                                    aria-label='Copy executable path'
                                    onClick={() => onCopy('exe', exeText)}
                                >
                                    {copiedField === 'exe' ? (
                                        <LuCheck className='size-3.5 text-emerald-400' aria-hidden='true' />
                                    ) : (
                                        <LuCopy className='size-3.5' aria-hidden='true' />
                                    )}
                                </button>
                            )}
                        </div>
                    )}
                    {showCommandRow && (
                        <div className='flex items-center justify-between gap-2 rounded-lg border border-[#272932] bg-[#121317] px-2.5 py-1.5'>
                            <div className='min-w-0'>
                                <span className='mr-2 text-[10px] uppercase tracking-wider text-muted-foreground'>
                                    Command
                                </span>
                                {commandText ? (
                                    <code className='break-all font-mono text-[11px] text-slate-300'>
                                        {commandText}
                                    </code>
                                ) : (
                                    commandField &&
                                    !commandField.ok && <DetailReasonBadge reason={commandField.reason} />
                                )}
                            </div>
                            {commandText && (
                                <button
                                    type='button'
                                    className='shrink-0 rounded p-1 text-muted-foreground hover:bg-[#23252d] hover:text-foreground'
                                    aria-label='Copy command line'
                                    onClick={() => onCopy('command', commandText)}
                                >
                                    {copiedField === 'command' ? (
                                        <LuCheck className='size-3.5 text-emerald-400' aria-hidden='true' />
                                    ) : (
                                        <LuCopy className='size-3.5' aria-hidden='true' />
                                    )}
                                </button>
                            )}
                        </div>
                    )}
                </div>
            )}
        </aside>
    )
}
