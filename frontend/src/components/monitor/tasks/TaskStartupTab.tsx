'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
    LuCircleCheck,
    LuCirclePause,
    LuExternalLink,
    LuInfo,
    LuLock,
    LuPlay,
    LuRotateCw,
    LuSearch,
    LuShieldOff,
    LuSquare,
    LuTriangleAlert,
    LuX,
} from 'react-icons/lu'
import type {
    NodeCapabilityStatus,
    StartupItem,
    StartupItemAction,
    StartupItemActionResult,
    StartupItemObservedState,
} from '@fullstack-starter/shared'
import { localCapabilityView } from '@/lib/monitor/sections/local-capability-view'
import { useNodeSection } from '@/lib/monitor/sections/use-node-sections'
import { desktopPlatform } from '@/lib/native/desktop'
import { monitor, type NodeInfo } from '../data'
import {
    MACOS_LOGIN_ITEMS_URL,
    STARTUP_INVENTORY_CAPABILITY,
    STARTUP_INVENTORY_CONFIG_KEY,
    STARTUP_ITEMS_SECTION,
    applyObservedStartupStates,
    filterStartupItems,
    formatStartupKind,
    groupStartupItems,
    isMacOsPlatform,
    isServiceStartupItem,
    parseStartupItems,
    startupActionGate,
    startupCapabilityState,
    summarizeStartupItems,
    type StartupActionGate,
    type StartupScopeFilter,
    type StartupStatusFilter,
} from './startup-items-model'

type StartupControlResponse = {
    supported: boolean
    connected: boolean
    capabilities?: NodeCapabilityStatus
}

type StartupActionStatusResponse = {
    id: string
    state: 'queued' | 'sent' | 'acked' | 'running' | 'succeeded' | 'failed' | 'expired' | 'cancelled'
    failureCode?: string
    result?: StartupItemActionResult
}

type ActionFeedback = {
    tone: 'ok' | 'error' | 'info'
    message: string
}

const TERMINAL_STATES = new Set(['succeeded', 'failed', 'expired', 'cancelled'])

function StartupItemRow({
    item,
    actionGate,
    busy,
    onAction,
}: {
    item: StartupItem
    actionGate: StartupActionGate
    busy: boolean
    onAction: (item: StartupItem, action: StartupItemAction) => void
}) {
    const canMutate = item.changeable && actionGate.visible && actionGate.enabled
    const isService = isServiceStartupItem(item)
    const toggleAction: StartupItemAction = item.enabled ? 'disable' : 'enable'

    return (
        <tr className='border-t border-[#23252c] transition-colors hover:bg-[#1b1d24]/80'>
            <td className='px-3 py-2.5 align-top'>
                <div className='flex flex-wrap items-center gap-2'>
                    <span className='font-medium text-foreground'>{item.name}</span>
                    <span className='rounded border border-[#32353f] bg-[#1b1d23] px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground'>
                        {formatStartupKind(item.kind)}
                    </span>
                </div>
                {(item.publisher || item.path) && (
                    <div className='mt-0.5 flex flex-col gap-0.5 text-[11px] text-muted-foreground'>
                        {item.publisher && <span>{item.publisher}</span>}
                        {item.path && (
                            <span className='max-w-[520px] truncate font-mono text-[11px] opacity-85' title={item.path}>
                                {item.path}
                            </span>
                        )}
                    </div>
                )}
            </td>
            <td className='whitespace-nowrap px-3 py-2.5 align-top'>
                {item.enabled ? (
                    <span className='inline-flex items-center gap-1 rounded-full border border-emerald-500/35 bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-300'>
                        <LuCircleCheck className='size-3' aria-hidden='true' />
                        Enabled
                    </span>
                ) : (
                    <span className='inline-flex items-center gap-1 rounded-full border border-slate-500/35 bg-slate-500/15 px-2 py-0.5 text-[11px] font-medium text-slate-300'>
                        <LuCirclePause className='size-3' aria-hidden='true' />
                        Disabled
                    </span>
                )}
            </td>
            <td className='whitespace-nowrap px-3 py-2.5 align-top font-mono text-xs tabular-nums'>
                {item.running ? (
                    <span className='inline-flex items-center gap-1.5 rounded-full border border-sky-500/35 bg-sky-500/15 px-2 py-0.5 text-[11px] font-sans font-medium text-sky-300'>
                        <span className='size-1.5 rounded-full bg-sky-400' aria-hidden='true' />
                        Running{item.pid != null ? ` · PID ${item.pid}` : ''}
                    </span>
                ) : (
                    <span className='text-[11px] font-sans text-muted-foreground'>Stopped</span>
                )}
            </td>
            <td className='px-3 py-2.5 align-top text-xs'>
                {!item.changeable ? (
                    <span className='inline-flex items-center gap-1 rounded-md border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-[11px] text-amber-200'>
                        <LuLock className='size-3 shrink-0 text-amber-300' aria-hidden='true' />
                        <span>{item.changeReason ?? 'Read-only'}</span>
                    </span>
                ) : !actionGate.visible ? (
                    <span className='text-[11px] text-muted-foreground'>Read-only</span>
                ) : (
                    <div className='flex flex-wrap items-center gap-2'>
                        <button
                            type='button'
                            role='switch'
                            aria-checked={item.enabled}
                            aria-label={`${item.enabled ? 'Disable' : 'Enable'} ${item.name}`}
                            title={!canMutate ? actionGate.reason : undefined}
                            disabled={!canMutate || busy}
                            onClick={() => onAction(item, toggleAction)}
                            className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50 ${
                                item.enabled
                                    ? 'border-emerald-500/60 bg-emerald-500/30'
                                    : 'border-[#3e414c] bg-[#1e2028]'
                            }`}
                        >
                            <span
                                className={`pointer-events-none inline-block size-3.5 rounded-full transition-transform ${
                                    item.enabled ? 'translate-x-4 bg-emerald-300' : 'translate-x-0.5 bg-slate-400'
                                }`}
                            />
                        </button>
                        {isService && (
                            <div className='flex items-center gap-1'>
                                {!item.running ? (
                                    <button
                                        type='button'
                                        aria-label={`Start ${item.name}`}
                                        title={!canMutate ? actionGate.reason : 'Start service'}
                                        disabled={!canMutate || busy}
                                        onClick={() => onAction(item, 'start')}
                                        className='inline-flex items-center gap-1 rounded border border-[#32353f] bg-[#1b1d23] px-1.5 py-0.5 text-[11px] text-foreground transition-colors hover:border-sky-400/50 hover:text-sky-200 disabled:cursor-not-allowed disabled:opacity-50'
                                    >
                                        <LuPlay className='size-3' aria-hidden='true' />
                                        <span>Start</span>
                                    </button>
                                ) : (
                                    <button
                                        type='button'
                                        aria-label={`Stop ${item.name}`}
                                        title={!canMutate ? actionGate.reason : 'Stop service'}
                                        disabled={!canMutate || busy}
                                        onClick={() => onAction(item, 'stop')}
                                        className='inline-flex items-center gap-1 rounded border border-[#32353f] bg-[#1b1d23] px-1.5 py-0.5 text-[11px] text-foreground transition-colors hover:border-amber-400/50 hover:text-amber-200 disabled:cursor-not-allowed disabled:opacity-50'
                                    >
                                        <LuSquare className='size-3' aria-hidden='true' />
                                        <span>Stop</span>
                                    </button>
                                )}
                                <button
                                    type='button'
                                    aria-label={`Restart ${item.name}`}
                                    title={!canMutate ? actionGate.reason : 'Restart service'}
                                    disabled={!canMutate || busy}
                                    onClick={() => onAction(item, 'restart')}
                                    className='inline-flex items-center gap-1 rounded border border-[#32353f] bg-[#1b1d23] px-1.5 py-0.5 text-[11px] text-foreground transition-colors hover:border-primary/50 hover:text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50'
                                >
                                    <LuRotateCw className={`size-3 ${busy ? 'animate-spin' : ''}`} aria-hidden='true' />
                                    <span>Restart</span>
                                </button>
                            </div>
                        )}
                    </div>
                )}
            </td>
        </tr>
    )
}

function StartupGroupTable({
    title,
    items,
    actionGate,
    busyItemId,
    onAction,
}: {
    title: string
    items: readonly StartupItem[]
    actionGate: StartupActionGate
    busyItemId: string | null
    onAction: (item: StartupItem, action: StartupItemAction) => void
}) {
    if (items.length === 0) return null
    return (
        <div className='overflow-hidden rounded-xl border border-[#2d2f36] bg-[#121318]'>
            <div className='flex items-center justify-between border-b border-[#25272d] bg-[#181920] px-3 py-2'>
                <h2 className='text-xs font-semibold uppercase tracking-wide text-muted-foreground'>{title}</h2>
                <span className='font-mono text-[11px] text-muted-foreground'>{items.length}</span>
            </div>
            <div className='overflow-x-auto'>
                <table className='w-full border-collapse text-left text-xs'>
                    <thead>
                        <tr className='border-b border-[#23252c] text-[11px] font-medium uppercase tracking-wide text-muted-foreground'>
                            <th className='px-3 py-2'>Item</th>
                            <th className='px-3 py-2'>Startup</th>
                            <th className='px-3 py-2'>State</th>
                            <th className='px-3 py-2'>Control</th>
                        </tr>
                    </thead>
                    <tbody>
                        {items.map((item) => (
                            <StartupItemRow
                                key={item.id}
                                item={item}
                                actionGate={actionGate}
                                busy={busyItemId === item.id}
                                onAction={onAction}
                            />
                        ))}
                    </tbody>
                </table>
            </div>
        </div>
    )
}

export default function TaskStartupTab({
    node,
    local,
    remoteCapabilities,
}: {
    node: NodeInfo
    local: boolean
    remoteCapabilities?: NodeCapabilityStatus
}) {
    const [query, setQuery] = useState('')
    const [scopeFilter, setScopeFilter] = useState<StartupScopeFilter>('all')
    const [statusFilter, setStatusFilter] = useState<StartupStatusFilter>('all')
    const [remoteControl, setRemoteControl] = useState<StartupControlResponse | null>(null)
    const [busyItemId, setBusyItemId] = useState<string | null>(null)
    const [feedback, setFeedback] = useState<ActionFeedback | null>(null)
    const [observedById, setObservedById] = useState<Record<string, StartupItemObservedState>>({})
    const mountedRef = useRef(true)

    useEffect(() => {
        mountedRef.current = true
        return () => {
            mountedRef.current = false
        }
    }, [])

    useEffect(() => {
        if (local) return
        let cancelled = false
        const load = async () => {
            try {
                const res = await monitor<StartupControlResponse>(`/nodes/${node.id}/startup-items/control`)
                if (!cancelled) setRemoteControl(res)
            } catch {
                if (!cancelled) setRemoteControl(null)
            }
        }
        void load()
        return () => {
            cancelled = true
        }
    }, [local, node.id])

    const startupResource = useNodeSection(node.id, STARTUP_ITEMS_SECTION, { local, enabled: true })
    const localCapResource = useNodeSection(node.id, 'capabilities', { local, enabled: local })

    const section = startupResource.section
    const sectionCollectedAt = section?.collectedAt

    useEffect(() => {
        if (sectionCollectedAt) {
            setObservedById({})
        }
    }, [sectionCollectedAt])

    const capabilities = useMemo(() => {
        if (!local) return remoteControl?.capabilities ?? remoteCapabilities
        return localCapResource.section ? localCapabilityView([localCapResource.section]) : undefined
    }, [local, localCapResource.section, remoteCapabilities, remoteControl?.capabilities])

    const capabilityState = startupCapabilityState(capabilities)
    const actionGate = useMemo(
        () =>
            startupActionGate(capabilities, {
                local,
                supported: local ? Boolean(desktopPlatform()?.localStartupAction) : Boolean(remoteControl?.supported),
            }),
        [capabilities, local, remoteControl?.supported],
    )
    const payload = useMemo(() => parseStartupItems(section), [section])
    const allItems = useMemo(
        () => applyObservedStartupStates(payload?.items ?? [], observedById),
        [observedById, payload?.items],
    )
    const summary = useMemo(() => summarizeStartupItems(allItems), [allItems])
    const filtered = useMemo(
        () => filterStartupItems(allItems, query, scopeFilter, statusFilter),
        [allItems, query, scopeFilter, statusFilter],
    )
    const grouped = useMemo(() => groupStartupItems(filtered), [filtered])
    const showMacOsNote = isMacOsPlatform(payload?.platform ?? node.platform)
    const isWithheld = capabilityState === 'disabled'
    const configHint = local
        ? `Set ${STARTUP_INVENTORY_CONFIG_KEY} = true in the local desktop config.toml (capability ${STARTUP_INVENTORY_CAPABILITY}).`
        : `Set ${STARTUP_INVENTORY_CONFIG_KEY} = true in the agent config.toml (capability ${STARTUP_INVENTORY_CAPABILITY}) and restart it.`

    const applyActionOutcome = useCallback((item: StartupItem, result: StartupItemActionResult) => {
        if (result.observed) {
            setObservedById((prev) => ({ ...prev, [item.id]: result.observed! }))
        }
        if (result.status === 'done') {
            const observed = result.observed
            const stateSummary = observed
                ? `${observed.enabled ? 'enabled' : 'disabled'}, ${observed.running ? `running${observed.pid != null ? ` (PID ${observed.pid})` : ''}` : 'stopped'}`
                : 'updated'
            setFeedback({ tone: 'ok', message: `${item.name}: observed state is now ${stateSummary}.` })
        } else {
            setFeedback({
                tone: 'error',
                message: result.reason ?? `${item.name}: action ${result.action} could not be completed.`,
            })
        }
    }, [])

    const handleAction = useCallback(
        async (item: StartupItem, action: StartupItemAction) => {
            if (busyItemId) return
            setBusyItemId(item.id)
            setFeedback(null)
            try {
                if (local) {
                    const platform = desktopPlatform()
                    if (!platform?.localStartupAction) {
                        setFeedback({ tone: 'error', message: 'Local startup actions are unavailable in this build.' })
                        return
                    }
                    const outcome = await platform.localStartupAction({ id: item.id, action, name: item.name })
                    if (!mountedRef.current) return
                    if (outcome.status === 'cancelled') {
                        setFeedback({ tone: 'info', message: `Cancelled ${action} for ${item.name}.` })
                        return
                    }
                    applyActionOutcome(item, outcome)
                    return
                }

                const queued = await monitor<{ ok: boolean; id: string; state: string }>(
                    `/nodes/${node.id}/startup-items/action`,
                    'POST',
                    { id: item.id, action },
                )
                const deadline = Date.now() + 30_000
                while (mountedRef.current && Date.now() < deadline) {
                    const status = await monitor<StartupActionStatusResponse>(
                        `/nodes/${node.id}/startup-items/actions/${queued.id}`,
                    )
                    if (!mountedRef.current) return
                    if (TERMINAL_STATES.has(status.state)) {
                        if (status.result) {
                            applyActionOutcome(item, status.result)
                        } else if (status.state === 'succeeded') {
                            setFeedback({ tone: 'ok', message: `${item.name}: action completed.` })
                        } else {
                            setFeedback({
                                tone: 'error',
                                message: `${item.name}: action ${status.state}${status.failureCode ? ` (${status.failureCode})` : ''}.`,
                            })
                        }
                        return
                    }
                    await new Promise((resolve) => setTimeout(resolve, 500))
                }
                if (mountedRef.current) {
                    setFeedback({ tone: 'info', message: `${item.name}: action is still running on the host.` })
                }
            } catch (error) {
                if (mountedRef.current) {
                    setFeedback({
                        tone: 'error',
                        message: error instanceof Error ? error.message : 'Could not run startup item action.',
                    })
                }
            } finally {
                if (mountedRef.current) setBusyItemId(null)
            }
        },
        [applyActionOutcome, busyItemId, local, node.id],
    )

    return (
        <div className='grid gap-3'>
            {showMacOsNote && (
                <div
                    role='note'
                    className='flex flex-wrap items-start justify-between gap-2 rounded-xl border border-sky-500/30 bg-sky-500/10 px-3.5 py-2.5 text-xs text-sky-100'
                >
                    <div className='flex items-start gap-2'>
                        <LuInfo className='mt-0.5 size-4 shrink-0 text-sky-300' aria-hidden='true' />
                        <p>
                            Login Items added through macOS System Settings cannot be read reliably without root
                            privileges. LaunchAgents and LaunchDaemons are listed below.
                        </p>
                    </div>
                    <a
                        href={MACOS_LOGIN_ITEMS_URL}
                        className='inline-flex shrink-0 items-center gap-1 rounded-md border border-sky-400/35 bg-sky-500/15 px-2 py-1 text-[11px] font-medium text-sky-200 transition-colors hover:bg-sky-500/25'
                        title='System Settings → General → Login Items'
                    >
                        <span>Open Login Items</span>
                        <LuExternalLink className='size-3' aria-hidden='true' />
                    </a>
                </div>
            )}

            {isWithheld && (
                <div
                    role='alert'
                    className='flex items-start gap-2.5 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-3 text-xs text-amber-100'
                >
                    <LuShieldOff className='mt-0.5 size-4 shrink-0 text-amber-300' aria-hidden='true' />
                    <div className='space-y-1'>
                        <p className='font-semibold text-amber-200'>Startup inventory is disabled on this host</p>
                        <p className='text-amber-100/90'>
                            Listing startup items is off by default on remote nodes. {configHint}
                        </p>
                    </div>
                </div>
            )}

            {!isWithheld && startupResource.status === 'loading' && (
                <p role='status' className='py-6 text-center text-sm text-muted-foreground'>
                    Loading startup items…
                </p>
            )}

            {!isWithheld && startupResource.status === 'error' && (
                <p
                    role='alert'
                    className='rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-300'
                >
                    {startupResource.error ?? 'Could not load startup items.'}
                </p>
            )}

            {!isWithheld && startupResource.status === 'ready' && section?.freshness === 'denied' && (
                <p
                    role='alert'
                    className='rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-200'
                >
                    The host was denied permission to read startup items.
                </p>
            )}

            {!isWithheld && startupResource.status === 'ready' && section?.freshness === 'unsupported' && (
                <p className='rounded-lg border border-[#2d2f36] bg-[#18191e] p-4 text-sm text-muted-foreground'>
                    Startup item discovery is not supported on this platform.
                </p>
            )}

            {!isWithheld && startupResource.status === 'ready' && section?.freshness === 'unknown' && (
                <div className='rounded-xl border border-[#2d2f36] bg-[#18191e] p-4 text-xs text-muted-foreground'>
                    <p className='font-medium text-foreground'>No startup item report received yet</p>
                    <p className='mt-1'>
                        {capabilityState === 'enabled'
                            ? 'Startup inventory is enabled. The first slow-tier report arrives within one collection interval.'
                            : configHint}
                    </p>
                </div>
            )}

            {!isWithheld && payload && (
                <>
                    {section?.freshness === 'stale' && (
                        <p className='rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200'>
                            Showing the last reported startup items. This report is stale and may be outdated.
                        </p>
                    )}

                    {payload.partialReasons.length > 0 && (
                        <div
                            role='status'
                            className='flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-100'
                        >
                            <LuTriangleAlert className='mt-0.5 size-4 shrink-0 text-amber-300' aria-hidden='true' />
                            <div className='space-y-1'>
                                <p className='font-medium text-amber-200'>Partial startup inventory</p>
                                <ul className='list-inside list-disc space-y-0.5 text-amber-100/90'>
                                    {payload.partialReasons.map((reason) => (
                                        <li key={reason}>{reason}</li>
                                    ))}
                                </ul>
                            </div>
                        </div>
                    )}

                    {payload.truncated && payload.total != null && (
                        <p className='text-xs text-muted-foreground'>
                            Showing {payload.items.length} of {payload.total} startup items.
                        </p>
                    )}

                    {!actionGate.enabled && actionGate.reason && (
                        <div
                            role='note'
                            className='flex items-start gap-2 rounded-xl border border-[#32353f] bg-[#17181f] px-3.5 py-2.5 text-xs text-muted-foreground'
                        >
                            <LuLock className='mt-0.5 size-3.5 shrink-0 text-amber-300' aria-hidden='true' />
                            <span>{actionGate.reason}</span>
                        </div>
                    )}

                    {feedback && (
                        <div
                            role={feedback.tone === 'error' ? 'alert' : 'status'}
                            className={`flex items-center justify-between gap-2 rounded-xl border px-3.5 py-2 text-xs ${
                                feedback.tone === 'ok'
                                    ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200'
                                    : feedback.tone === 'error'
                                      ? 'border-rose-500/35 bg-rose-500/10 text-rose-200'
                                      : 'border-sky-500/35 bg-sky-500/10 text-sky-200'
                            }`}
                        >
                            <span>{feedback.message}</span>
                            <button
                                type='button'
                                aria-label='Dismiss startup action message'
                                onClick={() => setFeedback(null)}
                                className='rounded p-0.5 opacity-80 hover:opacity-100'
                            >
                                <LuX className='size-3.5' aria-hidden='true' />
                            </button>
                        </div>
                    )}

                    <div className='flex flex-wrap items-center gap-2 text-xs'>
                        <span className='rounded-full border border-[#32343c] bg-[#1a1b20] px-2.5 py-1 font-mono text-[11px] text-foreground'>
                            {summary.total} items
                        </span>
                        <span className='rounded-full border border-emerald-500/30 bg-emerald-500/12 px-2.5 py-1 font-mono text-[11px] text-emerald-300'>
                            {summary.enabled} enabled
                        </span>
                        <span className='rounded-full border border-slate-500/30 bg-slate-500/12 px-2.5 py-1 font-mono text-[11px] text-slate-300'>
                            {summary.disabled} disabled
                        </span>
                        <span className='rounded-full border border-sky-500/30 bg-sky-500/12 px-2.5 py-1 font-mono text-[11px] text-sky-300'>
                            {summary.running} running
                        </span>
                        <span className='rounded-full border border-amber-500/25 bg-amber-500/10 px-2.5 py-1 font-mono text-[11px] text-amber-200'>
                            {summary.readOnly} protected/system
                        </span>
                    </div>

                    <div className='flex flex-wrap items-center justify-between gap-2.5'>
                        <div className='relative flex min-w-[230px] flex-1 items-center rounded-lg border border-[#32343c] bg-[#111215] focus-within:border-primary/60 sm:max-w-sm'>
                            <LuSearch
                                className='pointer-events-none ml-3 size-3.5 shrink-0 text-muted-foreground'
                                aria-hidden='true'
                            />
                            <input
                                type='search'
                                aria-label='Filter startup items'
                                placeholder='Filter name, publisher, path, kind…'
                                value={query}
                                onChange={(event) => setQuery(event.target.value)}
                                className='min-w-0 flex-1 bg-transparent px-2.5 py-1.5 text-xs text-foreground outline-none placeholder:text-muted-foreground/70'
                            />
                            {query && (
                                <button
                                    type='button'
                                    aria-label='Clear startup filter'
                                    className='mr-1.5 rounded p-1 text-muted-foreground hover:text-foreground'
                                    onClick={() => setQuery('')}
                                >
                                    <LuX className='size-3' aria-hidden='true' />
                                </button>
                            )}
                        </div>
                        <div className='flex flex-wrap items-center gap-1.5'>
                            <div className='flex items-center gap-1' role='group' aria-label='Filter startup scope'>
                                {(
                                    [
                                        ['all', 'All scopes'],
                                        ['user', `User (${summary.user})`],
                                        ['system', `System (${summary.system})`],
                                    ] as const
                                ).map(([id, label]) => (
                                    <button
                                        key={id}
                                        type='button'
                                        aria-pressed={scopeFilter === id}
                                        onClick={() => setScopeFilter(id)}
                                        className={`rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
                                            scopeFilter === id
                                                ? 'border-primary/50 bg-primary/15 text-foreground'
                                                : 'border-[#32343c] bg-[#1a1b20] text-muted-foreground hover:border-[#464954] hover:text-foreground'
                                        }`}
                                    >
                                        {label}
                                    </button>
                                ))}
                            </div>
                            <div className='flex items-center gap-1' role='group' aria-label='Filter startup status'>
                                {(
                                    [
                                        ['all', 'All states'],
                                        ['enabled', 'Enabled'],
                                        ['disabled', 'Disabled'],
                                        ['running', 'Running'],
                                    ] as const
                                ).map(([id, label]) => (
                                    <button
                                        key={id}
                                        type='button'
                                        aria-pressed={statusFilter === id}
                                        onClick={() => setStatusFilter(id)}
                                        className={`rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
                                            statusFilter === id
                                                ? 'border-sky-400/50 bg-sky-500/15 text-sky-200'
                                                : 'border-[#32343c] bg-[#1a1b20] text-muted-foreground hover:border-[#464954] hover:text-foreground'
                                        }`}
                                    >
                                        {label}
                                    </button>
                                ))}
                            </div>
                        </div>
                    </div>

                    {filtered.length === 0 ? (
                        <p className='rounded-xl border border-[#2d2f36] bg-[#18191e] p-4 text-center text-xs text-muted-foreground'>
                            {allItems.length === 0
                                ? 'No startup items were found on this host.'
                                : 'No startup items match the current filters.'}
                        </p>
                    ) : (
                        <div className='grid gap-3'>
                            <StartupGroupTable
                                title='User items'
                                items={grouped.user}
                                actionGate={actionGate}
                                busyItemId={busyItemId}
                                onAction={handleAction}
                            />
                            <StartupGroupTable
                                title='System items'
                                items={grouped.system}
                                actionGate={actionGate}
                                busyItemId={busyItemId}
                                onAction={handleAction}
                            />
                        </div>
                    )}
                </>
            )}
        </div>
    )
}
