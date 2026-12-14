'use client'

import { useEffect, useEffectEvent, useRef, useState } from 'react'
import {
    LuCheck,
    LuCircleAlert,
    LuCircleCheck,
    LuCopy,
    LuLoaderCircle,
    LuSlidersHorizontal,
    LuTerminal,
} from 'react-icons/lu'
import {
    capabilityGate,
    MONITOR_REFRESH_DEFAULT_MS,
    type MonitorWorkload,
    type WorkloadActions,
    type WorkloadOperation,
} from '@fullstack-starter/shared'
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
import { monitor } from './data'
import {
    operationButtonClass,
    operationIcons,
    operationStyles,
    workloadActionLabels as labels,
    workloadOperations,
} from './NodeContextMenu'

const messages = {
    queued: 'Waiting for the host',
    sent: 'Waiting for the runtime',
    done: 'The runtime accepted the request',
    failed: 'The runtime could not complete the request',
    unavailable: 'The workload or action is unavailable',
    expired: 'The request expired before delivery',
    unknown: 'The host did not confirm the outcome',
}

export default function WorkloadControls({
    hostId,
    local = false,
    signedIn,
    actionsEnabled,
    item,
    running,
    refreshIntervalMs,
    onObservedJob,
    quickAction,
}: {
    hostId?: string
    local?: boolean
    signedIn: boolean
    actionsEnabled: boolean
    item: MonitorWorkload
    running: boolean
    refreshIntervalMs?: number | null
    onObservedJob?: (job: NonNullable<WorkloadActions['job']>, name: string) => void
    quickAction?: { operation: WorkloadOperation }
}) {
    const localActions =
        local && typeof window !== 'undefined' ? window.nodeStatsDesktop?.localWorkloadActions : undefined
    const endpoint = !localActions && hostId ? '/nodes/' + encodeURIComponent(hostId) + '/workload-actions' : null
    const connected = Boolean(localActions || endpoint)
    const pollIntervalMs = refreshIntervalMs ?? MONITOR_REFRESH_DEFAULT_MS
    const [state, setState] = useState<WorkloadActions>()
    const [confirm, setConfirm] = useState<WorkloadOperation | null>(null)
    const [error, setError] = useState('')
    const [loadFailed, setLoadFailed] = useState(false)
    const [sending, setSending] = useState(false)
    const [copiedLogs, setCopiedLogs] = useState(false)
    const allowed = signedIn && actionsEnabled
    const job = allowed ? state?.job : undefined
    useEffect(() => {
        if (job && job.target === item.id) onObservedJob?.(job, item.name)
    }, [job, item.id, item.name, onObservedJob])
    const busy = sending || job?.status === 'queued' || job?.status === 'sent'
    const operations = workloadOperations(item, running)
    const lifecycleGate = capabilityGate(
        state?.capabilities,
        item.kind === 'kubernetes' ? 'kubernetesControl' : 'dockerControl',
    )
    const logsGate = capabilityGate(state?.capabilities, 'logRead')
    const gateOf = (operation: WorkloadOperation) => (operation === 'logs' ? logsGate : lifecycleGate)
    const lifecycleOps = lifecycleGate.visible ? operations.filter((op) => op !== 'logs') : []
    const hasLogsOp = logsGate.visible && operations.includes('logs')
    const handledQuickAction = useRef<typeof quickAction>(undefined)

    useEffect(() => {
        if (!allowed) {
            setConfirm(null)
            setState(undefined)
            setError('')
            setLoadFailed(false)
            return
        }
        if (!localActions && !endpoint) return
        const controller = new AbortController()
        let timer: ReturnType<typeof setTimeout>
        const path = endpoint + '?' + new URLSearchParams({ target: item.id })
        async function read() {
            const started = Date.now()
            try {
                const next = localActions
                    ? await localActions(item.id)
                    : await monitor<WorkloadActions>(path, 'GET', undefined, controller.signal)
                if (!controller.signal.aborted) {
                    setState(next)
                    setLoadFailed(false)
                }
            } catch {
                if (!controller.signal.aborted) {
                    setState(undefined)
                    setLoadFailed(true)
                }
            } finally {
                if (!controller.signal.aborted) {
                    timer = setTimeout(read, Math.max(0, pollIntervalMs - (Date.now() - started)))
                }
            }
        }
        void read()
        return () => {
            controller.abort()
            clearTimeout(timer)
        }
    }, [allowed, endpoint, item.id, localActions, pollIntervalMs])

    async function submit(operation: WorkloadOperation) {
        if (!allowed || !connected || !state?.available || busy || !operations.includes(operation)) return
        if (!gateOf(operation).enabled) return
        setSending(true)
        setError('')
        try {
            if (localActions) {
                setState(await localActions(item.id, operation))
            } else if (endpoint) {
                await monitor(endpoint, 'POST', { target: item.id, operation })
                setState(await monitor<WorkloadActions>(endpoint + '?' + new URLSearchParams({ target: item.id })))
            }
        } catch (e) {
            setError(e instanceof Error ? e.message : 'Could not submit this action.')
        } finally {
            setSending(false)
        }
    }

    function openAction(operation: WorkloadOperation) {
        if (!allowed || !gateOf(operation).enabled) return
        if (operation === 'logs') void submit(operation)
        else setConfirm(operation)
    }

    async function copyLogs(content: string) {
        try {
            await navigator.clipboard.writeText(content)
            setCopiedLogs(true)
            setTimeout(() => setCopiedLogs(false), 1500)
        } catch {
            // Clipboard access may be unavailable.
        }
    }

    const openQuickAction = useEffectEvent((operation: WorkloadOperation) => {
        if (!allowed || !state?.available || loadFailed) return
        if (busy) {
            setError('Another workload action is in progress.')
        } else if (!operations.includes(operation)) {
            setError('This action is unavailable for the current workload state.')
        } else if (!gateOf(operation).enabled) {
            setError(gateOf(operation).reason ?? 'This action is unavailable on this host.')
        } else {
            setError('')
            openAction(operation)
        }
    })

    useEffect(() => {
        if (!quickAction || handledQuickAction.current === quickAction) return
        if (allowed && connected && !state && !loadFailed) return
        handledQuickAction.current = quickAction
        openQuickAction(quickAction.operation)
    }, [quickAction, allowed, connected, state, loadFailed])

    const needsLogin = !signedIn
    const readiness =
        needsLogin || !connected
            ? {
                  tone: 'border-[#33353e] bg-[#1d1f25] text-muted-foreground',
                  dot: 'bg-slate-400',
                  text: needsLogin ? 'Log in to use this feature' : 'Pair this host to use workload controls.',
              }
            : !actionsEnabled || state?.available === false
              ? {
                    tone: 'border-amber-500/35 bg-amber-500/12 text-amber-200',
                    dot: 'bg-amber-400',
                    text: localActions
                        ? 'Enable workload controls in Settings → This machine and keep local collection running.'
                        : 'Workload controls are unavailable for this target on the paired host.',
                }
              : !state
                ? loadFailed
                    ? {
                          tone: 'border-rose-500/35 bg-rose-500/12 text-rose-300',
                          dot: 'bg-rose-400',
                          text: 'Could not reach workload controls. Retrying…',
                      }
                    : {
                          tone: 'border-[#33353e] bg-[#1d1f25] text-muted-foreground',
                          dot: 'bg-slate-400 animate-pulse',
                          text: 'Checking host controls…',
                      }
                : {
                      tone: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
                      dot: 'bg-emerald-400',
                      text: 'Host controls ready',
                  }

    const logText = job?.operation === 'logs' && job.logs !== undefined ? job.logs : null
    const logLines = logText ? logText.split('\n').length : 0

    return (
        <section
            className='mb-4 overflow-hidden rounded-xl border border-[#2d2f37] bg-[#16171c]/95 shadow-sm'
            aria-label='Workload actions'
        >
            <div className='flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5'>
                <div className='flex min-w-0 flex-wrap items-center gap-2.5'>
                    <span className='flex size-8 shrink-0 items-center justify-center rounded-lg border border-primary/35 bg-primary/12 text-primary'>
                        <LuSlidersHorizontal className='size-4' aria-hidden='true' />
                    </span>
                    <div className='min-w-0'>
                        <div className='flex flex-wrap items-center gap-2'>
                            <span className='text-xs font-semibold tracking-tight text-foreground'>
                                Workload controls
                            </span>
                            <span
                                className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium ${readiness.tone}`}
                            >
                                <span className={`size-1.5 rounded-full ${readiness.dot}`} aria-hidden='true' />
                                <span>{readiness.text}</span>
                            </span>
                        </div>
                    </div>
                </div>

                {signedIn && operations.length > 0 && (
                    <div className='flex flex-wrap items-center gap-2'>
                        {lifecycleOps.map((operation) => {
                            const Icon = operationIcons[operation]
                            const activeOp = busy && job?.operation === operation
                            return (
                                <button
                                    key={operation}
                                    type='button'
                                    disabled={Boolean(!allowed || busy || !state?.available || !lifecycleGate.enabled)}
                                    title={lifecycleGate.reason}
                                    onClick={() => openAction(operation)}
                                    className={`${operationButtonClass} ${operationStyles[operation]}`}
                                >
                                    {activeOp ? (
                                        <LuLoaderCircle className='size-3.5 animate-spin' aria-hidden='true' />
                                    ) : (
                                        <Icon className='size-3.5' aria-hidden='true' />
                                    )}
                                    <span>{labels[operation]}</span>
                                </button>
                            )
                        })}
                        {lifecycleOps.length > 0 && hasLogsOp && (
                            <span className='hidden h-5 w-px bg-[#2d2f37] sm:inline-block' aria-hidden='true' />
                        )}
                        {hasLogsOp && (
                            <button
                                type='button'
                                disabled={Boolean(!allowed || busy || !state?.available || !logsGate.enabled)}
                                title={logsGate.reason}
                                onClick={() => openAction('logs')}
                                className={`${operationButtonClass} ${operationStyles.logs}`}
                            >
                                {busy && job?.operation === 'logs' ? (
                                    <LuLoaderCircle className='size-3.5 animate-spin' aria-hidden='true' />
                                ) : (
                                    <LuTerminal className='size-3.5' aria-hidden='true' />
                                )}
                                <span>{labels.logs}</span>
                            </button>
                        )}
                    </div>
                )}
            </div>

            {allowed && error && (
                <div className='border-t border-rose-500/25 bg-rose-500/10 px-3.5 py-2'>
                    <p role='alert' className='inline-flex items-center gap-2 text-xs text-rose-300'>
                        <LuCircleAlert className='size-3.5 shrink-0' aria-hidden='true' />
                        <span>{error}</span>
                    </p>
                </div>
            )}

            {job && (
                <div className='border-t border-[#262830] bg-[#121317]/90 px-3.5 py-2'>
                    <p role='status' className='inline-flex items-center gap-2 text-xs text-[#e2e3e8]'>
                        {job.status === 'done' ? (
                            <LuCircleCheck className='size-3.5 shrink-0 text-emerald-400' aria-hidden='true' />
                        ) : job.status === 'queued' || job.status === 'sent' ? (
                            <LuLoaderCircle
                                className='size-3.5 shrink-0 animate-spin text-primary'
                                aria-hidden='true'
                            />
                        ) : (
                            <LuCircleAlert className='size-3.5 shrink-0 text-amber-300' aria-hidden='true' />
                        )}
                        <span>
                            {job.operation === 'logs' ? 'Logs' : labels[job.operation]} ·{' '}
                            {job.operation === 'logs' && job.status === 'done'
                                ? job.logs === undefined
                                    ? 'Log excerpt expired'
                                    : 'Recent log excerpt'
                                : messages[job.status]}
                        </span>
                    </p>
                </div>
            )}

            {logText !== null && (
                <div className='border-t border-[#262830] bg-[#0e0f12]'>
                    <div className='flex items-center justify-between gap-2 border-b border-[#202229] px-3.5 py-1.5 text-[11px] text-muted-foreground'>
                        <span className='inline-flex items-center gap-1.5 font-mono'>
                            <LuTerminal className='size-3 text-sky-400' aria-hidden='true' />
                            <span>stdout / stderr</span>
                            <span className='rounded bg-[#1e2027] px-1.5 py-0.5 text-[10px] tabular-nums'>
                                {logLines} {logLines === 1 ? 'line' : 'lines'}
                            </span>
                        </span>
                        {logText && (
                            <button
                                type='button'
                                className='inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-[#1e2027] hover:text-foreground'
                                onClick={() => void copyLogs(logText)}
                            >
                                {copiedLogs ? (
                                    <>
                                        <LuCheck className='size-3 text-emerald-400' aria-hidden='true' />
                                        <span className='text-emerald-300'>Copied</span>
                                    </>
                                ) : (
                                    <>
                                        <LuCopy className='size-3' aria-hidden='true' />
                                        <span>Copy logs</span>
                                    </>
                                )}
                            </button>
                        )}
                    </div>
                    <pre
                        tabIndex={0}
                        aria-label='Recent workload logs'
                        className='max-h-72 overflow-auto whitespace-pre-wrap wrap-anywhere p-3.5 font-mono text-xs leading-relaxed text-[#d7dae2]'
                    >
                        {logText || 'The workload has no recent log output.'}
                    </pre>
                </div>
            )}

            <AlertDialog
                open={allowed && confirm !== null}
                onOpenChange={(open) => {
                    if (!open) setConfirm(null)
                }}
            >
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>
                            {confirm && labels[confirm]} {item.name}?
                        </AlertDialogTitle>
                        <AlertDialogDescription>
                            {item.deployment && confirm === 'stop'
                                ? 'This scales the Deployment to zero and saves its replica count for Start.'
                                : item.kind === 'kubernetes' && !item.level && !item.deployment && confirm === 'restart'
                                  ? 'This evicts the Pod so its controller can replace it. The cluster may deny eviction.'
                                  : (item.level === 'Docker runtime' || item.level === 'Kubernetes cluster') &&
                                      (confirm === 'stop' || confirm === 'restart')
                                    ? 'This affects the entire runtime and may interrupt its workloads.'
                                    : confirm === 'restart'
                                      ? 'Restarting may interrupt requests or background jobs.'
                                      : 'The selected host will apply this action to the workload.'}
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <AlertDialogAction
                            variant={confirm === 'stop' ? 'destructive' : 'default'}
                            disabled={Boolean(
                                !allowed ||
                                busy ||
                                !state?.available ||
                                (confirm && (!operations.includes(confirm) || !gateOf(confirm).enabled)),
                            )}
                            onClick={() => {
                                if (confirm) void submit(confirm)
                            }}
                        >
                            {confirm && labels[confirm]}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </section>
    )
}
