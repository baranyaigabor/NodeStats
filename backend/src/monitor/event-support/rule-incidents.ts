import { UPTIME_ALERT_RULE_PREFIX } from '@fullstack-starter/shared'
import type { Pool } from 'pg'
import { AlertEngine } from '../alerts/alert-engine.js'

type Database = Pick<Pool, 'query'>

const UPTIME_KEY_PATTERN = `${UPTIME_ALERT_RULE_PREFIX}%`

/**
 * Lists the rule keys of the incidents of an account that the alert engine holds for uptime rules.
 * @param db Pool or client.
 * @param userId Owner account.
 * @param onlyOpen When true, only incidents that are pending or firing.
 */
export async function uptimeIncidentKeys(db: Database, userId: string, onlyOpen: boolean): Promise<string[]> {
    const { rows } = await db.query<{ rule_key: string }>(
        `SELECT rule_key FROM monitor_alert_state
         WHERE user_id = $1 AND rule_key LIKE $2 AND ($3::boolean = false OR state IN ('pending', 'firing'))
         ORDER BY rule_key`,
        [userId, UPTIME_KEY_PATTERN, onlyOpen],
    )
    return rows.map((row) => row.rule_key)
}

/**
 * Closes the incidents behind some rule keys: a firing incident ends with a recorded recovery and the state is dropped,
 * so a later rule starts clean.
 * @param engine Alert engine.
 * @param userId Owner account.
 * @param keys Rule keys to close.
 * @param now Epoch milliseconds.
 */
export async function closeIncidents(
    engine: AlertEngine,
    userId: string,
    keys: readonly string[],
    now: number,
): Promise<void> {
    if (!keys.length) return
    await engine.retire(userId, keys, now)
    for (const key of keys) await engine.discard(userId, key)
}
