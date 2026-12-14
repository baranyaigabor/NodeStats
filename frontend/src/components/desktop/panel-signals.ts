import {
    maxActiveAlerts,
    type ActiveAlert,
    type ActiveAlertsSource,
    type SnoozeEndpoint,
} from '@fullstack-starter/shared/workspace-panel'

/** The part of a local alert record the quick panel needs. */
export type AlertRecord = { id: string; rule: string; status: string }

/**
 * Active alerts derived from the local alert history of this workspace window. Another source, for example a server
 * feed, can replace it without changing the quick panel.
 *
 * @param records Reads the current local alert records.
 * @returns A source that reports the firing alerts of the requested nodes.
 */
export function createLocalActiveAlerts(records: () => readonly AlertRecord[]): ActiveAlertsSource {
    return {
        read(nodeIds) {
            const known = new Set(nodeIds)
            const alerts: ActiveAlert[] = []
            for (const { id, rule, status } of records()) {
                if (status !== 'firing' || !known.has(id)) continue
                alerts.push({ nodeId: id, rule })
                if (alerts.length === maxActiveAlerts) break
            }
            return alerts
        },
    }
}

/**
 * Snooze destination until the alert engine exposes a snooze API. The footer keeps `Snooze 1h` disabled while this
 * endpoint reports itself as unavailable.
 */
export const unavailableSnooze: SnoozeEndpoint = {
    available: false,
    run: () => Promise.reject(new Error('Snoozing alerts is not available yet.')),
}
