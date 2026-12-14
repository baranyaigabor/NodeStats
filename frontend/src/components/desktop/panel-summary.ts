import {
    SUMMARY_FEED_MAX_ALERTS,
    type AlertOverview,
    type SummaryFeedAlert,
    type SummaryFeedMetric,
    type SummaryFeedSelection,
} from '@fullstack-starter/shared'
import type { AlertPreferences } from '@fullstack-starter/shared/workspace-panel'
import { monitor, type Tree } from '@/components/monitor/data'
import { extraTrayMetrics, utilizationMetrics, type TrayMetric } from '@/lib/native/desktop'
import type { SummaryFeedClient } from './summary-feed-client'

/** How often the firing alerts are read from the account while the feed is not live. */
export const PANEL_ALERT_POLL_MS = 30_000

/**
 * Chooses what the feed has to carry for the quick panel: utilization always, and the extra readings that the tray
 * shows or that an enabled alert rule reads. Workloads are only needed for the restart rule.
 *
 * @param groups Metric groups shown in the tray.
 * @param rules Alert preferences of this device.
 * @returns The selection to subscribe with.
 */
export function panelFeedSelection(groups: readonly TrayMetric[], rules: AlertPreferences): SummaryFeedSelection {
    const wanted = new Set<SummaryFeedMetric>(utilizationMetrics)
    for (const group of groups) if (extraTrayMetrics.some((extra) => extra === group)) wanted.add(group)
    if (rules.disk) wanted.add('storage')
    if (rules.upload || rules.download) wanted.add('network')
    return { metrics: [...wanted], workloads: rules.restarts }
}

/**
 * Reads the incidents of the account that are firing through the API. It is the source of the panel's server alerts
 * whenever the live feed is not available.
 *
 * @param signal Cancels the request.
 * @returns The firing incidents, bounded like the feed bounds them.
 */
export async function pollFiringAlerts(signal: AbortSignal): Promise<SummaryFeedAlert[]> {
    const { incidents } = await monitor<AlertOverview>('/alerts/overview?events=1', 'GET', undefined, signal)
    return incidents
        .filter(({ state }) => state === 'firing')
        .slice(0, SUMMARY_FEED_MAX_ALERTS)
        .map(({ nodeId, rule }) => ({ nodeId, rule }))
}

/** Where the panel gets the nodes and the firing alerts from. */
export type PanelSummary = {
    /** Reads the nodes from the live feed, or from the summary API while the feed is not live. */
    readTree(signal: AbortSignal): Promise<Pick<Tree, 'nodes'>>
    /** The firing alerts of the account known at the time of the last read. */
    firingAlerts(): readonly SummaryFeedAlert[]
}

/**
 * Combines the live feed with the polling endpoints it falls back to. A live feed answers without any request; when it
 * is missing, still connecting or lost, the summary API and the alert overview answer exactly as before.
 *
 * @param input Sources and clock.
 * @param input.feed The live feed, or nothing when the panel polls only.
 * @param input.pollTree Reads the summary tree through the API.
 * @param input.pollAlerts Reads the firing alerts through the API.
 * @param input.now Current epoch milliseconds.
 * @returns The reader used by the panel.
 */
export function createPanelSummary({
    feed,
    pollTree,
    pollAlerts,
    now = Date.now,
}: {
    feed: Pick<SummaryFeedClient, 'read'> | undefined
    pollTree: (signal: AbortSignal) => Promise<Pick<Tree, 'nodes'>>
    pollAlerts: (signal: AbortSignal) => Promise<readonly SummaryFeedAlert[]>
    now?: () => number
}): PanelSummary {
    let alerts: readonly SummaryFeedAlert[] = []
    let alertsReadAt = Number.NEGATIVE_INFINITY

    return {
        async readTree(signal) {
            const live = feed?.read()
            if (live) {
                alerts = live.alerts
                alertsReadAt = Number.NEGATIVE_INFINITY
                return { nodes: live.nodes }
            }
            const tree = await pollTree(signal)
            if (now() - alertsReadAt >= PANEL_ALERT_POLL_MS) {
                alertsReadAt = now()
                alerts = await pollAlerts(signal).catch(() => alerts)
            }
            return tree
        },
        firingAlerts: () => alerts,
    }
}
