import type { RollupStep } from '../rollup/rollup-steps.js'

/** Days an alert event is kept. Open incidents live in the state table and are never pruned. */
export const ALERT_EVENT_RETENTION_DAYS = 30

/** Most alert events that one pass deletes. */
export const ALERT_EVENT_PRUNE_BATCH = 1000

/**
 * Deletes snoozes that ended more than a day ago and alert events past their retention. Event deliveries go with their
 * event. The step reports the deleted events, so a large backlog is drained by quick follow-up passes.
 */
export const expireAlertRecords: RollupStep = async (client) => {
    await client.query("DELETE FROM monitor_alert_mute WHERE muted_until < now() - interval '1 day'")
    const { rowCount } = await client.query(
        `DELETE FROM monitor_alert_event WHERE id IN (
             SELECT id FROM monitor_alert_event
             WHERE occurred_at < now() - make_interval(days => $1)
             ORDER BY occurred_at LIMIT $2
         )`,
        [ALERT_EVENT_RETENTION_DAYS, ALERT_EVENT_PRUNE_BATCH],
    )
    return rowCount ?? 0
}
