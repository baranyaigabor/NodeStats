import { MEMORY_GROWTH_ALERT_RULE_PREFIX } from '@fullstack-starter/shared'
import { closingTarget } from '../alerts/alert-engine.js'
import type { AlertClient, AlertTarget } from '../alerts/alert-types.js'

/** Most open memory growth incidents of one account that are listed or closed at once. */
export const MAX_OPEN_MEMORY_INCIDENTS = 1000

/** An open memory growth incident of an account. */
export type OpenMemoryIncident = { rule: string; nodeId: string; nodeName: string }

type IncidentRow = { rule_key: string; node_id: string; node_name: string | null }

/**
 * Lists the memory growth incidents of an account that are pending or firing.
 * @param client Database client.
 * @param userId Owner account.
 */
export async function openMemoryIncidents(client: AlertClient, userId: string): Promise<OpenMemoryIncident[]> {
    const { rows } = await client.query<IncidentRow>(
        `SELECT s.rule_key, s.node_id, n.name AS node_name
         FROM monitor_alert_state s JOIN monitor_node n ON n.id = s.node_id
         WHERE s.user_id=$1 AND starts_with(s.rule_key, $2) AND s.state IN ('pending','firing')
         ORDER BY s.rule_key, s.node_id LIMIT $3`,
        [userId, MEMORY_GROWTH_ALERT_RULE_PREFIX, MAX_OPEN_MEMORY_INCIDENTS],
    )
    return rows.map((row) => ({ rule: row.rule_key, nodeId: row.node_id, nodeName: row.node_name ?? '' }))
}

/**
 * Builds the targets that close incidents with a healthy observation and a reason.
 * @param incidents Incidents to close.
 * @param detail Text of the closing event.
 */
export function closingTargets(incidents: readonly OpenMemoryIncident[], detail: string): AlertTarget[] {
    return incidents.map((incident) => closingTarget(incident, detail))
}
