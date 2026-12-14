import { maxActiveAlerts, type ActiveAlert, type ActiveAlertsSource } from '@fullstack-starter/shared/workspace-panel'
import type { SummaryFeedAlert } from '@fullstack-starter/shared'

/** The part of a local alert record the quick panel needs. */
export type AlertRecord = { id: string; rule: string; status: string }

/**
 * Active alerts derived from the local alert history of this workspace window.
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
 * Active alerts of the account, as the server evaluates them. Alerts that belong to no node are left out, and an alert
 * of the paired copy of this machine is shown on the local entry because the panel lists the machine once.
 *
 * @param read Reads the firing alerts of the account.
 * @param localAlias Reads the account node id of this machine, when it is paired.
 * @param localId Id under which the panel lists this machine.
 * @returns A source that reports the firing alerts of the requested nodes.
 */
export function createServerActiveAlerts(
    read: () => readonly SummaryFeedAlert[],
    localAlias: () => string | undefined,
    localId: string,
): ActiveAlertsSource {
    return {
        read(nodeIds) {
            const known = new Set(nodeIds)
            const alias = localAlias()
            const alerts: ActiveAlert[] = []
            for (const { nodeId, rule } of read()) {
                const id = nodeId === alias && alias !== undefined ? localId : nodeId
                if (id === null || !known.has(id)) continue
                alerts.push({ nodeId: id, rule })
                if (alerts.length === maxActiveAlerts) break
            }
            return alerts
        },
    }
}

/**
 * Combines alert sources. An alert that more than one source reports is listed once.
 *
 * @param sources Sources in priority order.
 * @returns A source that reports the union, bounded by {@link maxActiveAlerts}.
 */
export function mergeActiveAlerts(...sources: readonly ActiveAlertsSource[]): ActiveAlertsSource {
    return {
        read(nodeIds) {
            const seen = new Set<string>()
            const merged: ActiveAlert[] = []
            for (const source of sources) {
                for (const alert of source.read(nodeIds)) {
                    const key = `${alert.nodeId}\u0000${alert.rule}`
                    if (seen.has(key)) continue
                    seen.add(key)
                    merged.push(alert)
                    if (merged.length === maxActiveAlerts) return merged
                }
            }
            return merged
        },
    }
}
