'use client'

import { useEffect, useState, type ReactNode } from 'react'
import { createAlertMonitor } from '@fullstack-starter/shared/workspace-panel'
import { showWebAlert } from './web-alerts'
import { usePathname, useRouter } from 'next/navigation'
import { monitor, online } from '@/components/monitor/data'
import { createWorkspaceTreePoller } from '@/components/monitor/workspace-tree-poller'
import {
    extraReadings,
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
import { MONITOR_REFRESH_LOCAL_DEFAULT_MS } from '@fullstack-starter/shared'
import { useSession } from '@/lib/use-session'
import { workspacePath } from '@/lib/auth-redirect'
import { ApiError } from '@/lib/api/errors'
import { toast } from 'sonner'

export default function DesktopRuntime({ children }: { children: ReactNode }) {
    const pathname = usePathname()
    if (pathname === '/tasks' || pathname.startsWith('/tasks/')) return children
    return <DesktopRuntimeActive>{children}</DesktopRuntimeActive>
}

function DesktopRuntimeActive({ children }: { children: ReactNode }) {
    const [evaluate] = useState(() => createAlertMonitor())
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
    const { offline, overload, threshold } = alerts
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
        if (!platform && !user) {
            evaluate({ signedIn: false })
            return
        }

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

        const publish = (state: Pick<TrayState, 'phase' | 'nodes'>) => {
            if (signal.aborted) return
            const next = {
                ...state,
                signedIn: Boolean(user),
                account: user,
                hudSize,
                hudFontSize,
                metrics: groups,
                alerts: { offline, overload, threshold },
            }
            if (platform) {
                void platform.updateTray(next).catch(() => undefined)
            } else {
                for (const alert of evaluate(next)) {
                    const id = alert.id
                    showWebAlert(
                        alert.title,
                        alert.body,
                        id ? () => router.push(workspacePath + '?node=' + encodeURIComponent(id)) : undefined,
                    )
                }
            }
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
                    readings: live ? extraReadings(local.sample.metrics) : undefined,
                }
                publishCombined('ready')
            } catch {
                // Retry local snapshot after interval.
            } finally {
                if (!signal.aborted) {
                    localTimer = setTimeout(refreshLocal, Math.max(0, localIntervalMs - (Date.now() - started)))
                }
            }
        }

        let remoteIntervalMs = PANEL_IDLE_REFRESH_MS
        const remote = user
            ? createWorkspaceTreePoller({
                  account: user,
                  // Remote alerts and the system tray continue updating in the background.
                  visible: () => true,
                  intervalMs: () => remoteIntervalMs,
                  read: (remoteSignal) =>
                      readPanelNodes({
                          pinnedNode,
                          favoriteIds,
                          groups,
                          overload,
                          signal: remoteSignal,
                          local:
                              platform && latestLocal
                                  ? { pairedId: pairedLocalId, host: localHost, node: latestLocal }
                                  : undefined,
                      }),
                  onTree: (snapshot) => {
                      latestRemote = platform ? snapshot.filter((entry) => entry.id !== localNodeId) : snapshot
                      hasRemote = true
                      remoteIntervalMs = remotePanelRefreshMs(latestRemote)
                      publishCombined('ready')
                  },
                  onError: (error) => {
                      if (error instanceof ApiError && error.kind === 'rate-limited') return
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

        if (platform) void refreshLocal()
        remote?.updateVisibility()

        return () => {
            controller.abort()
            clearTimeout(localTimer)
            remote?.stop()
            channel?.close()
        }
    }, [
        user,
        pinnedNode,
        metricKey,
        favoriteKey,
        offline,
        overload,
        threshold,
        hudSize,
        hudFontSize,
        localRefreshIntervalMs,
        overlayRunning,
        pairedLocalId,
        evaluate,
        router,
    ])

    return children
}
