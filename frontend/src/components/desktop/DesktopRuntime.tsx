'use client'

import { useEffect, useMemo, useRef, type ReactNode } from 'react'
import { useAlertDelivery, useLatest, useServerPreferenceSync } from './alert-delivery'
import { firingRules, observeForPreview, recordAlerts } from './alert-inbox'
import { splitBySource } from './alert-routing'
import { createAlertMonitor, type AlertPreferences } from '@fullstack-starter/shared/workspace-panel'
import { usePathname, useRouter } from 'next/navigation'
import { monitor, online } from '@/components/monitor/data'
import { createWorkspaceTreePoller } from '@/components/monitor/workspace-tree-poller'
import { ApiError } from '@/lib/api/errors'
import {
    extraReadings,
    observableWorkloads,
    localPanelRefreshMs,
    PANEL_IDLE_REFRESH_MS,
    readPanelNodes,
    reconcileOverlayPosition,
    remotePanelRefreshMs,
    shouldPushOverlay,
    shouldRefreshOnPanelOpen,
    utilization,
} from './panel-data'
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
import { monitorWorkloads, MONITOR_REFRESH_LOCAL_DEFAULT_MS } from '@fullstack-starter/shared'
import { useSession } from '@/lib/use-session'
import { isDesktop } from '@/lib/native/platform'
import { toast } from 'sonner'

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
        pinnedNode,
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

    useEffect(
        () =>
            desktopPlatform()?.onNavigate((path) => {
                if (path === '/desktop#alert-inbox') {
                    window.dispatchEvent(new Event('nodestats:open-alert-inbox'))
                    return
                }
                router.push(path)
            }),
        [router],
    )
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
            void recordAlerts(user, transitions, { ...rules, mutes: latestAlerts.current.mutes }).then(
                (notifications) => {
                    if (signal.aborted || !notifications.length) return
                    const { local, server } = splitBySource(user, latestAlerts.current.serverEvaluation, notifications)
                    const report = (alerts: typeof notifications, options?: { channels: boolean }) =>
                        void platform
                            .notifyAlerts?.(user, alerts, options)
                            .catch(() => toast.error('Could not deliver a desktop alert.'))
                    if (local.length) report(local)
                    if (server.length) report(server, { channels: false })
                },
            )
        }

        const publish = (state: Pick<TrayState, 'phase' | 'nodes'>) => {
            if (signal.aborted) return
            const next = {
                ...state,
                nodes: state.nodes?.map((node) => ({ ...node, workloads: undefined })),
                signedIn: Boolean(user),
                account: user,
                hudSize,
                hudFontSize,
                metrics: groups,
            }
            void platform.updateTray(next).catch(() => undefined)
        }

        const publishCombined = (fallbackPhase: TrayState['phase'] = 'ready') => {
            if (signal.aborted) return
            let nodes: TrayNode[]
            if (!latestLocal) {
                nodes = latestRemote
            } else if (pinnedNode && latestRemote.length > 0 && latestRemote[0].id === pinnedNode) {
                nodes = [latestRemote[0], latestLocal, ...latestRemote.slice(1)]
            } else {
                nodes = [latestLocal, ...latestRemote]
            }
            publish({ phase: hasRemote || latestLocal ? 'ready' : fallbackPhase, nodes })
        }

        publish({ phase: 'loading' })

        const localIntervalMs = localPanelRefreshMs(localRefreshIntervalMs)
        let localInFlight = false
        let lastLocalAt = 0
        let lastRemoteAt = 0

        async function refreshLocal() {
            const started = Date.now()
            localInFlight = true
            try {
                const local = await platform.localSnapshot()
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
                    sampleAt: local.sample.at,
                    values: utilization(live ? local.sample.metrics : []),
                    workloads:
                        live && user && rules.restarts
                            ? observableWorkloads(monitorWorkloads(local.sample.metrics))
                            : undefined,
                    readings: live ? extraReadings(local.sample.metrics) : undefined,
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
        const remote = user
            ? createWorkspaceTreePoller({
                  account: user,
                  visible: () => true,
                  intervalMs: () => remoteIntervalMs,
                  read: (remoteSignal) =>
                      readPanelNodes({
                          pinnedNode,
                          favoriteIds,
                          groups,
                          alerts: rules,
                          signal: remoteSignal,
                          local: latestLocal
                              ? { pairedId: pairedLocalId, host: localHost, node: latestLocal }
                              : undefined,
                      }),
                  onTree: (snapshot) => {
                      latestRemote = snapshot.filter((entry) => entry.id !== localNodeId)
                      observe('remote', latestRemote)
                      hasRemote = true
                      lastRemoteAt = Date.now()
                      remoteIntervalMs = remotePanelRefreshMs(latestRemote)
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
                channel.onmessage = () => remote.refresh()
            } catch {
                // BroadcastChannel may be unavailable in restricted contexts.
            }
        }

        void refreshLocal()
        remote?.updateVisibility()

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
            remote?.stop()
            channel?.close()
        }
    }, [
        user,
        pinnedNode,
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

    return null
}
