'use client'

import { useEffect, useMemo, type ReactNode } from 'react'
import { firingRules, observeForPreview, recordAlerts } from './alert-inbox'
import { createAlertMonitor, type AlertPreferences } from '@fullstack-starter/shared/workspace-panel'
import { showWebAlert } from './web-alerts'
import { usePathname, useRouter } from 'next/navigation'
import { monitor, online } from '@/components/monitor/data'
import {
    extraReadings,
    observableWorkloads,
    localPanelRefreshMs,
    PANEL_IDLE_REFRESH_MS,
    readPanelNodes,
    remotePanelRefreshMs,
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
    type TrayNode,
    type TrayState,
} from '@/lib/native/desktop'
import { monitorWorkloads, MONITOR_REFRESH_LOCAL_DEFAULT_MS } from '@fullstack-starter/shared'
import { useSession } from '@/lib/use-session'
import { workspaceHref } from '@/lib/auth-redirect'
import { toast } from 'sonner'

export default function DesktopRuntime({ children }: { children: ReactNode }) {
    const pathname = usePathname()
    if (pathname === '/tasks' || pathname.startsWith('/tasks/')) return children
    return <DesktopRuntimeActive>{children}</DesktopRuntimeActive>
}

function DesktopRuntimeActive({ children }: { children: ReactNode }) {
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
    const alertKey = JSON.stringify(alerts)
    const evaluators = useMemo(
        () => ({
            local: createAlertMonitor((host) => firingRules(user, host)),
            remote: createAlertMonitor((host) => firingRules(user, host)),
        }),
        [user],
    )
    const router = useRouter()
    const collector = useCollectorStatus(user)
    const overlayRunning = useOverlayStatus()?.running === true
    const pairedLocalId = collector?.nodeId
    const code = collector?.status === 'pairing' ? collector.code : undefined

    useEffect(() => desktopPlatform()?.onNavigate((path) => router.push(path)), [router])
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
        const platform = desktopPlatform()
        if (isPending || (!platform && !user)) return
        const rules: AlertPreferences = JSON.parse(alertKey)

        const controller = new AbortController()
        const { signal } = controller
        let localTimer: ReturnType<typeof setTimeout>
        let remoteTimer: ReturnType<typeof setTimeout>
        const groups = metricKey
            .split(',')
            .filter((group): group is (typeof trayMetrics)[number] => trayMetrics.some((metric) => metric === group))
        const favoriteIds = new Set<string>(JSON.parse(favoriteKey))
        let latestLocal: TrayNode | undefined
        let localHost: { hostname?: string | null; platform: string; arch?: string | null } | undefined
        let latestRemote: TrayNode[] = []
        let hasRemote = false

        const observe = (source: 'local' | 'remote', nodes: TrayNode[], failed = false) => {
            if (signal.aborted) return
            const at = Date.now()
            observeForPreview(user, nodes, at, failed)
            const transitions = evaluators[source](
                { signedIn: !!user, account: user, phase: failed ? 'error' : 'ready', nodes, alerts: rules },
                at,
            )
            if (!transitions.length) return
            void recordAlerts(user, transitions, rules).then((notifications) => {
                if (signal.aborted || !notifications.length) return
                if (platform?.notifyAlerts) {
                    void platform
                        .notifyAlerts(user, notifications)
                        .catch(() => toast.error('Could not deliver a desktop alert.'))
                } else
                    for (const alert of notifications) {
                        showWebAlert(alert.title, alert.body, () =>
                            router.push(workspaceHref(user) + '?node=' + encodeURIComponent(alert.id)),
                        )
                    }
            })
        }

        const publish = (state: Pick<TrayState, 'phase' | 'nodes'>) => {
            if (signal.aborted || !platform) return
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

        const localIntervalMs = localPanelRefreshMs(overlayRunning, localRefreshIntervalMs)

        async function refreshLocal() {
            const started = Date.now()
            try {
                const local = await platform!.localSnapshot()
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
                        live && rules.restarts
                            ? observableWorkloads(monitorWorkloads(local.sample.metrics))
                            : undefined,
                    readings: live ? extraReadings(local.sample.metrics) : undefined,
                }
                observe('local', [latestLocal])
                publishCombined('ready')
            } catch {
                observe('local', latestLocal ? [latestLocal] : [], true)
            } finally {
                if (!signal.aborted) {
                    localTimer = setTimeout(refreshLocal, Math.max(0, localIntervalMs - (Date.now() - started)))
                }
            }
        }

        let remoteInFlight = false
        async function refreshRemote() {
            if (remoteInFlight || signal.aborted) return
            remoteInFlight = true
            const started = Date.now()
            let nextDelay = remotePanelRefreshMs(latestRemote)
            try {
                const snapshot = await readPanelNodes({
                    pinnedNode,
                    favoriteIds,
                    groups,
                    overload: rules.overload || rules.disk,
                    signal,
                    local:
                        platform && latestLocal
                            ? {
                                  pairedId: pairedLocalId,
                                  host: localHost,
                                  node: latestLocal,
                              }
                            : undefined,
                })
                if (signal.aborted) return
                latestRemote = platform ? snapshot.filter((entry) => entry.id !== localNodeId) : snapshot
                observe('remote', latestRemote)
                hasRemote = true
                nextDelay = remotePanelRefreshMs(latestRemote)
                publishCombined('ready')
            } catch {
                observe('remote', latestRemote, true)
                if (!signal.aborted && !latestLocal && !hasRemote) publish({ phase: 'error' })
                nextDelay = PANEL_IDLE_REFRESH_MS
            } finally {
                remoteInFlight = false
                if (!signal.aborted) {
                    remoteTimer = setTimeout(refreshRemote, Math.max(0, nextDelay - (Date.now() - started)))
                }
            }
        }

        let channel: BroadcastChannel | undefined
        if (user && typeof BroadcastChannel !== 'undefined') {
            try {
                channel = new BroadcastChannel('nodestats:refresh')
                channel.onmessage = () => {
                    if (signal.aborted) return
                    clearTimeout(remoteTimer)
                    void refreshRemote()
                }
            } catch {
                // BroadcastChannel may be unavailable in restricted contexts.
            }
        }

        if (platform) void refreshLocal()
        if (user) void refreshRemote()
        else if (!platform) publish({ phase: 'ready', nodes: [] })

        return () => {
            controller.abort()
            clearTimeout(localTimer)
            clearTimeout(remoteTimer)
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
        overlayRunning,
        pairedLocalId,
        evaluators,
        router,
    ])

    return children
}
