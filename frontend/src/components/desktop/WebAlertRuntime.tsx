'use client'

import { useEffect, useMemo } from 'react'
import { createAlertMonitor, type AlertPreferences } from '@fullstack-starter/shared/workspace-panel'
import { monitor } from '@/components/monitor/data'
import { createWorkspaceTreePoller } from '@/components/monitor/workspace-tree-poller'
import { ApiError } from '@/lib/api/errors'
import { useDesktopPreferences, type TrayNode } from '@/lib/native/desktop'
import { useAlertDelivery, useLatest, useServerPreferenceSync } from './alert-delivery'
import { firingRules, observeForPreview, recordAlerts } from './alert-inbox'
import { splitBySource } from './alert-routing'
import { PANEL_IDLE_REFRESH_MS, readPanelNodes, remotePanelRefreshMs } from './panel-data'

/** Records alerts for the in-app inbox and forwards them to configured delivery channels. */
export default function WebAlertRuntime({ user }: { user: string }) {
    const { alerts } = useDesktopPreferences(user)
    const { mutes, ...evaluationRules } = alerts
    const alertKey = JSON.stringify(evaluationRules)
    const { serverEvaluation } = useAlertDelivery(user)
    const latest = useLatest({ mutes, serverEvaluation })
    useServerPreferenceSync(user, alerts)
    const evaluate = useMemo(() => createAlertMonitor((host) => firingRules(user, host)), [user])

    useEffect(() => {
        const controller = new AbortController()
        const { signal } = controller
        const rules: AlertPreferences = JSON.parse(alertKey)
        let nodes: TrayNode[] = []
        let intervalMs = PANEL_IDLE_REFRESH_MS

        function observe(failed: boolean) {
            if (signal.aborted) return
            const at = Date.now()
            observeForPreview(user, nodes, at, failed)
            const transitions = evaluate(
                { signedIn: true, account: user, phase: failed ? 'error' : 'ready', nodes, alerts: rules },
                at,
            )
            if (!transitions.length) return
            void recordAlerts(user, transitions, { ...rules, mutes: latest.current.mutes })
                .then((notifications) => {
                    const { local } = splitBySource(user, latest.current.serverEvaluation, notifications)
                    if (signal.aborted || !local.length) return
                    const alerts = local.map(({ id, rule, status, at }) => ({ id, rule, status, at }))
                    return monitor('/notification-channels/publish', 'POST', { alerts }, signal)
                })
                .catch(() => undefined)
        }

        const poller = createWorkspaceTreePoller({
            account: user,
            visible: () => true,
            intervalMs: () => intervalMs,
            read: (remoteSignal) =>
                readPanelNodes({
                    pinnedNode: '',
                    favoriteIds: new Set<string>(),
                    groups: [],
                    alerts: rules,
                    signal: remoteSignal,
                }),
            onTree: (snapshot) => {
                nodes = snapshot
                intervalMs = remotePanelRefreshMs(nodes)
                observe(false)
            },
            onError: (error) => {
                if (error instanceof ApiError && error.kind === 'rate-limited') return
                intervalMs = PANEL_IDLE_REFRESH_MS
                observe(true)
            },
        })

        poller.updateVisibility()
        return () => {
            controller.abort()
            poller.stop()
        }
    }, [user, alertKey, evaluate, latest])

    return null
}
