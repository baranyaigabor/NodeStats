'use client'

import { useEffect, useEffectEvent, useMemo, useRef, type ReactNode } from 'react'
import { useAlertDelivery, useLatest, useServerPreferenceSync } from './alert-delivery'
import { firingRules, observeForPreview, recordAlerts, useAlertInbox } from './alert-inbox'
import { splitBySource } from './alert-routing'
import { withLocalAlertEvidence } from './local-alert-evidence'
import { localHealthChecks } from '@/components/monitor/health/health-alert-input'
import { createAlertMonitor, type AlertPreferences } from '@fullstack-starter/shared/workspace-panel'
import { usePathname, useRouter } from 'next/navigation'
import { monitor, online } from '@/components/monitor/data'
import { createWorkspaceTreePoller } from '@/components/monitor/workspace-tree-poller'
import { ApiError } from '@/lib/api/errors'
import { createPanelBackend } from './panel-backend'
import {
    extraReadings,
    observableWorkloads,
    localPanelRefreshMs,
    PANEL_IDLE_REFRESH_MS,
    pollSummaryTree,
    readPanelNodes,
    reconcileOverlayPosition,
    remotePanelRefreshMs,
    shouldPushOverlay,
    shouldRefreshOnPanelOpen,
    utilization,
} from './panel-data'
import { resolveNodeLink } from './panel-links'
import { arrangePanelNodes, prunePinPreferences, togglePinPreferences } from './panel-pins'
import { useAlertSnoozes } from './alert-snooze'
import { createDetailsSession } from './panel-details'
import {
    forceQuitProcess,
    loadNodeDetails,
    restartWorkload,
    type PanelNodeRef,
    type PanelPolicy,
} from './panel-node-details'
import { connectPanelIntents } from './panel-intents'
import { createPanelSnooze, createTransientNotice } from './panel-snooze'
import { createPanelSummary, panelFeedSelection, pollFiringAlerts } from './panel-summary'
import { createLocalActiveAlerts, createServerActiveAlerts, mergeActiveAlerts } from './panel-signals'
import { createSummaryFeedClient } from './summary-feed-client'
import { createSummaryFeedTransport } from './summary-feed-transport'
import {
    desktopPlatform,
    localNodeId,
    normalizeLocalRefreshIntervalMs,
    rememberLocalCollectionPreference,
    saveDesktopPreferences,
    useLocalCollectionPaused,
    useCollectorStatus,
    useDesktopPreferences,
    useOverlayStatus,
    trayMetrics,
    type OverlayPosition,
    type TrayNode,
    type TrayState,
} from '@/lib/native/desktop'
import {
    monitorWorkloads,
    MONITOR_REFRESH_LOCAL_DEFAULT_MS,
    supportsTaskManager,
    type SummaryFeedAlert,
} from '@fullstack-starter/shared'
import { useSession } from '@/lib/use-session'
import { workspacePath } from '@/lib/auth-redirect'
import { isDesktop } from '@/lib/native/platform'
import { toast } from 'sonner'

const unlistedNode = 'This node is no longer listed.'

const nodeRef = (node: TrayNode): PanelNodeRef => ({
    id: node.id,
    local: node.id === localNodeId,
    refreshIntervalMs: node.refreshIntervalMs,
})

const panelPolicy = (user: string | undefined, ref: PanelNodeRef, workloadManagement: boolean): PanelPolicy => ({
    signedIn: Boolean(user),
    workloadControl: Boolean(user) && (!ref.local || workloadManagement),
})

export default function DesktopRuntime({ children }: { children: ReactNode }) {
    return (
        <>
            {isDesktop && <DesktopRuntimeGate />}
            {children}
        </>
    )
}

function DesktopRuntimeGate() {
    const pathname = usePathname()
    const platform = desktopPlatform()
    // Older preloads only distinguish the dedicated Task Manager by its route.
    const taskWindow = platform?.isTaskWindow ?? (pathname === '/tasks' || pathname.startsWith('/tasks/'))
    return !platform || taskWindow ? null : <DesktopRuntimeActive />
}

function DesktopRuntimeActive() {
    const { data, isPending } = useSession()
    const user = isPending ? undefined : data?.user.id
    const preferences = useDesktopPreferences(user)
    const {
        metrics,
        pinnedNodes,
        taskManagement,
        workloadManagement,
        favorites,
        shortcut,
        alerts,
        hudSize,
        hudFontSize,
        localRefreshIntervalMs,
    } = preferences
    const collectorPaused = useLocalCollectionPaused(user)
    const metricKey = metrics.join(',')
    const favoriteKey = JSON.stringify(favorites)
    const pinKey = JSON.stringify(pinnedNodes)
    const overlayKey = JSON.stringify(preferences.overlay)
    const { mutes, ...evaluationRules } = alerts
    const alertKey = JSON.stringify(evaluationRules)
    const { serverEvaluation } = useAlertDelivery(user)
    const latestAlerts = useLatest({ mutes, serverEvaluation })
    useServerPreferenceSync(user, alerts)
    const evaluators = useMemo(
        () => ({
            local: createAlertMonitor((host) => firingRules(user, host)),
            remote: createAlertMonitor((host) => firingRules(user, host)),
        }),
        [user],
    )
    const router = useRouter()
    const collector = useCollectorStatus(user)
    const overlayStatus = useOverlayStatus()
    const hudStored = overlayStatus?.configured
    const hudPosition = overlayStatus?.position
    const adoptedHudPosition = useRef<OverlayPosition | undefined>(undefined)
    const pairedLocalId = collector?.nodeId
    const code = collector?.status === 'pairing' ? collector.code : undefined
    const incidents = useAlertInbox(user)
    const serverAlerts = useRef<readonly SummaryFeedAlert[]>([])
    const activeAlerts = useMemo(
        () =>
            mergeActiveAlerts(
                createLocalActiveAlerts(() => incidents),
                createServerActiveAlerts(
                    () => serverAlerts.current,
                    () => pairedLocalId,
                    localNodeId,
                ),
            ),
        [incidents, pairedLocalId],
    )
    const firingKey = useMemo(
        () =>
            JSON.stringify(
                incidents
                    .filter(({ status }) => status === 'firing')
                    .map(({ id, rule }) => [id, rule])
                    .sort(),
            ),
        [incidents],
    )
    const panelNodes = useRef<TrayNode[]>([])
    const republishPanel = useRef<(() => void) | undefined>(undefined)
    const livePanel = useRef({ preferences, activeAlerts, pairedLocalId })
    const queuedLink = useRef<string | null>(null)
    const { quickSnooze } = useAlertSnoozes(user)
    const snoozeNotice = useMemo(() => createTransientNotice(() => republishPanel.current?.()), [])

    useEffect(() => {
        livePanel.current = { preferences, activeAlerts, pairedLocalId }
    })
    useEffect(() => {
        republishPanel.current?.()
    }, [pinKey, firingKey, pairedLocalId])
    useEffect(() => snoozeNotice.dispose, [snoozeNotice])

    const followLink = useEffectEvent((path: string) => {
        const resolution = resolveNodeLink(path, user)
        if (resolution.action === 'reject') toast.error('That node belongs to a different account.')
        else router.push(resolution.path)
    })
    const openLink = useEffectEvent((path: string) => {
        if (isPending) queuedLink.current = path
        else followLink(path)
    })

    useEffect(
        () =>
            desktopPlatform()?.onNavigate((path) => {
                if (path === '/desktop#alert-inbox') {
                    window.dispatchEvent(new Event('nodestats:open-alert-inbox'))
                    return
                }
                openLink(path)
            }),
        [],
    )

    useEffect(() => {
        if (isPending) return
        const queued = queuedLink.current
        queuedLink.current = null
        const current = queued ?? window.location.pathname + window.location.search + window.location.hash
        const resolution = resolveNodeLink(current, user)
        if (resolution.action === 'reject') {
            toast.error('That node belongs to a different account.')
            router.replace(workspacePath)
        } else if (queued) router.push(resolution.path)
        else if (resolution.path !== current) router.replace(resolution.path)
    }, [isPending, user, router])
    useEffect(
        () =>
            desktopPlatform()?.onNotificationFailure(() => {
                toast.error('Desktop notifications are unavailable. Check your system settings.')
            }),
        [],
    )

    useEffect(() => {
        void desktopPlatform()
            ?.setShortcut(shortcut)
            .catch(() => undefined)
    }, [shortcut])

    useEffect(() => {
        const platform = desktopPlatform()
        if (!platform) return
        if (user) rememberLocalCollectionPreference(collectorPaused)
        void platform.setLocalCollection(!collectorPaused).catch(() => undefined)
    }, [user, collectorPaused])

    useEffect(() => {
        if (isPending) return
        void desktopPlatform()
            ?.setLocalWorkloadManagement?.(Boolean(user) && workloadManagement)
            .catch(() => undefined)
    }, [user, isPending, workloadManagement])

    useEffect(() => {
        const platform = desktopPlatform()
        if (!platform || isPending) return
        void platform
            .syncCollector(user ?? null, !collectorPaused, taskManagement, workloadManagement)
            .catch(() => undefined)
    }, [user, isPending, collectorPaused, taskManagement, workloadManagement])

    useEffect(() => {
        void desktopPlatform()
            ?.setLocalRefreshInterval?.(localRefreshIntervalMs)
            .catch(() => undefined)
    }, [localRefreshIntervalMs])

    useEffect(() => {
        const platform = desktopPlatform()
        if (!platform?.onLocalRefreshInterval) return
        return platform.onLocalRefreshInterval((next) => {
            const normalized = normalizeLocalRefreshIntervalMs(next)
            if (normalized === localRefreshIntervalMs) return
            saveDesktopPreferences(user, { ...preferences, localRefreshIntervalMs: normalized })
        })
    }, [user, preferences, localRefreshIntervalMs])

    useEffect(() => {
        const platform = desktopPlatform()
        if (!shouldPushOverlay(isPending, hudStored) || !platform?.configureOverlay) return
        void platform.configureOverlay(JSON.parse(overlayKey)).catch(() => undefined)
    }, [isPending, hudStored, overlayKey])

    useEffect(() => {
        const plan = reconcileOverlayPosition({
            pending: isPending,
            configured: hudStored,
            stored: hudPosition,
            seen: adoptedHudPosition.current,
            preferred: preferences.overlay.position,
        })
        if (!plan) return
        adoptedHudPosition.current = plan.seen
        if (plan.save) {
            saveDesktopPreferences(user, { ...preferences, overlay: { ...preferences.overlay, position: plan.seen } })
        }
    }, [isPending, hudStored, hudPosition, user, preferences])

    useEffect(() => {
        if (!user || !code || isPending || collectorPaused) return
        const controller = new AbortController()
        let retry: ReturnType<typeof setTimeout>
        async function approve() {
            try {
                await monitor('/pair/approve', 'POST', { code }, controller.signal)
            } catch {
                // Approval is single-use. The collector also polls after a lost approval response.
                if (!controller.signal.aborted) retry = setTimeout(approve, 5000)
            }
        }
        void approve()
        return () => {
            controller.abort()
            clearTimeout(retry)
        }
    }, [user, code, isPending, collectorPaused])

    useEffect(() => {
        const bridge = desktopPlatform()
        if (!bridge || isPending) return
        const platform = bridge
        const rules: AlertPreferences = JSON.parse(alertKey)

        const controller = new AbortController()
        const { signal } = controller
        let localTimer: ReturnType<typeof setTimeout>
        const groups = metricKey
            .split(',')
            .filter((group): group is (typeof trayMetrics)[number] => trayMetrics.some((metric) => metric === group))
        const favoriteIds = new Set<string>(JSON.parse(favoriteKey))
        let latestLocal: TrayNode | undefined
        let localHost: { hostname?: string | null; platform: string; arch?: string | null } | undefined
        let latestRemote: TrayNode[] = []
        let hasRemote = false

        const observe = (source: 'local' | 'remote', nodes: TrayNode[], failed = false) => {
            if (!user || signal.aborted) return
            const at = Date.now()
            observeForPreview(user, nodes, at, failed)
            const transitions = evaluators[source](
                { signedIn: true, account: user, phase: failed ? 'error' : 'ready', nodes, alerts: rules },
                at,
            )
            if (!transitions.length) return
            // Only this machine's own alerts read the local history. Remote alerts are recorded as they are.
            const attach =
                source === 'local' && platform.attachLocalAlertEvidence
                    ? (alerts: typeof transitions) => platform.attachLocalAlertEvidence!(alerts)
                    : undefined
            void withLocalAlertEvidence(transitions, attach)
                .then((stamped) => recordAlerts(user, stamped, { ...rules, mutes: latestAlerts.current.mutes }))
                .then((notifications) => {
                    if (signal.aborted || !notifications.length) return
                    const { local, server } = splitBySource(user, latestAlerts.current.serverEvaluation, notifications)
                    const report = (alerts: typeof notifications, options?: { channels: boolean }) =>
                        void platform
                            .notifyAlerts?.(user, alerts, options)
                            .catch(() => toast.error('Could not deliver a desktop alert.'))
                    if (local.length) report(local)
                    if (server.length) report(server, { channels: false })
                })
        }

        const publish = (state: Pick<TrayState, 'phase' | 'nodes'>) => {
            if (signal.aborted) return
            const { preferences: live, activeAlerts: alertSource } = livePanel.current
            const nodes = state.nodes?.map((node) => ({ ...node, workloads: undefined }))
            const next: TrayState = {
                ...state,
                nodes,
                signedIn: Boolean(user),
                account: user,
                hudSize,
                hudFontSize,
                metrics: groups,
                pins: live.pinnedNodes,
                activeAlerts: alertSource.read(nodes?.map(({ id }) => id) ?? []),
                snooze: { available: true, notice: snoozeNotice.current() },
            }
            void platform.updateTray(next).catch(() => undefined)
        }

        const publishCombined = (fallbackPhase: TrayState['phase'] = 'ready') => {
            if (signal.aborted) return
            const { preferences: live, pairedLocalId: paired } = livePanel.current
            const nodes = arrangePanelNodes(
                latestLocal,
                latestRemote,
                live.pinnedNodes,
                new Set(paired ? [paired] : []),
            )
            panelNodes.current = nodes
            publish({ phase: hasRemote || latestLocal ? 'ready' : fallbackPhase, nodes })
        }

        const pruneMissingPins = (snapshot: readonly TrayNode[]) => {
            const { preferences: live, pairedLocalId: paired } = livePanel.current
            const known = new Set([localNodeId, ...(paired ? [paired] : []), ...snapshot.map(({ id }) => id)])
            const pruned = prunePinPreferences(live, known)
            if (pruned) saveDesktopPreferences(user, pruned)
        }

        publish({ phase: 'loading' })
        serverAlerts.current = []

        const localIntervalMs = localPanelRefreshMs(localRefreshIntervalMs)
        let localInFlight = false
        let lastLocalAt = 0
        let lastRemoteAt = 0

        async function refreshLocal() {
            const started = Date.now()
            localInFlight = true
            try {
                const readLocal = (platform as { localSummary?: typeof platform.localSnapshot }).localSummary
                const local = await (readLocal ? readLocal() : platform.localSnapshot())
                if (signal.aborted) return
                localHost = {
                    hostname: local.node.hostname,
                    platform: local.node.platform,
                    arch: local.node.arch,
                }
                const live = local.status === 'collecting' && online(local.sample.at, localRefreshIntervalMs)
                latestLocal = {
                    id: localNodeId,
                    name: local.node.name,
                    status: live ? 'Live' : 'Paired',
                    favorite: favoriteIds.has(localNodeId) || Boolean(pairedLocalId && favoriteIds.has(pairedLocalId)),
                    refreshIntervalMs: localRefreshIntervalMs ?? MONITOR_REFRESH_LOCAL_DEFAULT_MS,
                    taskManager: supportsTaskManager({ platform: local.node.platform }, true),
                    sampleAt: local.sample.at,
                    values: utilization(live ? local.sample.metrics : []),
                    workloads:
                        live && user && rules.restarts
                            ? observableWorkloads(monitorWorkloads(local.sample.metrics))
                            : undefined,
                    readings: live ? extraReadings(local.sample.metrics) : undefined,
                    health: live ? localHealthChecks(local.sections) : undefined,
                }
                observe('local', [latestLocal])
                lastLocalAt = Date.now()
                publishCombined('ready')
            } catch {
                observe('local', latestLocal ? [latestLocal] : [], true)
            } finally {
                localInFlight = false
                if (!signal.aborted) {
                    localTimer = setTimeout(refreshLocal, Math.max(0, localIntervalMs - (Date.now() - started)))
                }
            }
        }

        let remoteIntervalMs = PANEL_IDLE_REFRESH_MS
        const feed = user
            ? createSummaryFeedClient({ connect: createSummaryFeedTransport(panelFeedSelection(groups, rules)) })
            : undefined
        const summary = createPanelSummary({ feed, pollTree: pollSummaryTree, pollAlerts: pollFiringAlerts })
        const remote = user
            ? createWorkspaceTreePoller({
                  account: user,
                  visible: () => true,
                  intervalMs: () => remoteIntervalMs,
                  read: (remoteSignal) =>
                      readPanelNodes({
                          pins: livePanel.current.preferences.pinnedNodes,
                          favoriteIds,
                          groups,
                          alerts: rules,
                          signal: remoteSignal,
                          readTree: summary.readTree,
                          local: latestLocal
                              ? { pairedId: pairedLocalId, host: localHost, node: latestLocal }
                              : undefined,
                      }),
                  onTree: (snapshot) => {
                      latestRemote = snapshot.filter((entry) => entry.id !== localNodeId)
                      serverAlerts.current = summary.firingAlerts()
                      observe('remote', latestRemote)
                      hasRemote = true
                      lastRemoteAt = Date.now()
                      remoteIntervalMs = remotePanelRefreshMs(latestRemote)
                      pruneMissingPins(snapshot)
                      publishCombined('ready')
                  },
                  onError: (error) => {
                      if (error instanceof ApiError && error.kind === 'rate-limited') return
                      observe('remote', latestRemote, true)
                      if (!latestLocal && !hasRemote) publish({ phase: 'error' })
                      remoteIntervalMs = PANEL_IDLE_REFRESH_MS
                  },
              })
            : undefined

        let channel: BroadcastChannel | undefined
        if (remote && typeof BroadcastChannel !== 'undefined') {
            try {
                channel = new BroadcastChannel('nodestats:refresh')
                channel.onmessage = ({ data }: MessageEvent<{ nodeId?: unknown }>) => {
                    if (typeof data?.nodeId === 'string' && latestRemote.some(({ id }) => id === data.nodeId)) {
                        remote.refresh()
                    }
                }
            } catch {
                // BroadcastChannel may be unavailable in restricted contexts.
            }
        }

        republishPanel.current = () => {
            if (hasRemote || latestLocal) publishCombined()
        }
        void refreshLocal()
        remote?.updateVisibility()
        const stopFeedUpdates = feed?.subscribe(() => remote?.refresh())
        feed?.start()

        const stopPanelRefresh = platform.onTrayPanelVisible?.((visible) => {
            if (!visible || signal.aborted) return
            const now = Date.now()
            if (!localInFlight && shouldRefreshOnPanelOpen(lastLocalAt, now)) {
                clearTimeout(localTimer)
                void refreshLocal()
            }
            if (shouldRefreshOnPanelOpen(lastRemoteAt, now)) remote?.refresh()
        })

        return () => {
            controller.abort()
            clearTimeout(localTimer)
            stopPanelRefresh?.()
            republishPanel.current = undefined
            stopFeedUpdates?.()
            feed?.stop()
            remote?.stop()
            channel?.close()
        }
    }, [
        user,
        metricKey,
        favoriteKey,
        alertKey,
        isPending,
        hudSize,
        hudFontSize,
        localRefreshIntervalMs,
        pairedLocalId,
        evaluators,
        latestAlerts,
    ])

    const nodeContext = useEffectEvent((nodeId: string) => {
        const platform = desktopPlatform()
        const node = panelNodes.current.find(({ id }) => id === nodeId)
        if (!platform || !node) return undefined
        const ref = nodeRef(node)
        return { node, ref, policy: panelPolicy(user, ref, workloadManagement), backend: createPanelBackend(platform) }
    })
    const loadDetails = useEffectEvent(async (nodeId: string, signal: AbortSignal) => {
        const context = nodeContext(nodeId)
        if (!context) return { nodeId, status: 'unavailable' as const, message: unlistedNode }
        return loadNodeDetails({ ...context, signal })
    })
    const quitProcess = useEffectEvent((nodeId: string, pid: number, started: string) => {
        const context = nodeContext(nodeId)
        return context ? forceQuitProcess({ ...context, pid, started }) : Promise.reject(new Error(unlistedNode))
    })
    const restartTarget = useEffectEvent((nodeId: string, target: string) => {
        const context = nodeContext(nodeId)
        return context ? restartWorkload({ ...context, target }) : Promise.reject(new Error(unlistedNode))
    })
    const snoozeScopes = useEffectEvent((scopes: Parameters<typeof quickSnooze>[0]) => quickSnooze(scopes))
    const describeNode = useEffectEvent((nodeId: string) => {
        const name = panelNodes.current.find(({ id }) => id === nodeId)?.name
        return name === undefined ? undefined : { name, pairedId: livePanel.current.pairedLocalId }
    })
    const changePin = useEffectEvent((nodeId: string, pinned: boolean) => {
        const next = togglePinPreferences(livePanel.current.preferences, nodeId, pinned)
        if (next) saveDesktopPreferences(user, next)
    })

    useEffect(() => {
        const platform = desktopPlatform()
        if (isPending || !platform?.onPanelIntent || !platform.publishPanelDetails) return
        const publishDetails = platform.publishPanelDetails
        const session = createDetailsSession({
            load: loadDetails,
            publish: (details) => void publishDetails(details).catch(() => undefined),
        })
        const onIntent = platform.onPanelIntent
        const onPanelVisible = platform.onTrayPanelVisible
        return connectPanelIntents({
            source: {
                onIntent: (listener) => onIntent.call(platform, listener),
                onPanelVisible: onPanelVisible && ((listener) => onPanelVisible.call(platform, listener)),
            },
            session,
            actions: {
                quitProcess,
                restartTarget,
                changePin,
                snooze: createPanelSnooze({ localNodeId, quickSnooze: snoozeScopes, describeNode }),
                reportSnooze: snoozeNotice.show,
            },
        })
    }, [isPending, user])

    return null
}
