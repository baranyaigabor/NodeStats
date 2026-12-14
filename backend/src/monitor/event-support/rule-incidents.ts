import type { Pool } from 'pg'
import { AlertEngine } from '../alerts/alert-engine.js'

type Database = Pick<Pool, 'query'>

const TEMPLATE_KEY_PART_COUNT = 3

/**
 * Reads the rule id out of the rule key of a rule template incident, which is `<prefix><rule id>:<target id>`.
 * @param prefix Prefix of the rule keys of the template, such as `uptime:`.
 * @param key Rule key of an incident.
 * @returns The rule id, or null when the key does not belong to the template.
 */
export function ruleIdOfTemplateKey(prefix: string, key: string): string | null {
    const parts = key.split(':')
    return parts.length === TEMPLATE_KEY_PART_COUNT && `${parts[0]}:` === prefix ? (parts[1] ?? null) : null
}

/**
 * Lists the rule keys of the incidents of an account that the alert engine holds for one family of rule templates.
 * @param db Pool or client.
 * @param userId Owner account.
 * @param prefix Prefix of the rule keys of the template, such as `uptime:`. It must not contain `%` or `_`.
 * @param onlyOpen When true, only incidents that are pending or firing.
 */
export async function ruleIncidentKeys(
    db: Database,
    userId: string,
    prefix: string,
    onlyOpen: boolean,
): Promise<string[]> {
    const { rows } = await db.query<{ rule_key: string }>(
        `SELECT rule_key FROM monitor_alert_state
         WHERE user_id = $1 AND rule_key LIKE $2 AND ($3::boolean = false OR state IN ('pending', 'firing'))
         ORDER BY rule_key`,
        [userId, `${prefix}%`, onlyOpen],
    )
    return rows.map((row) => row.rule_key)
}

/**
 * Ends the open incidents behind some rule keys with a recorded recovery. The state of the incident stays, because it
 * carries the episode counter: an incident that comes back under the same key, such as after a rule was enabled again,
 * must open a new episode, or the alert engine would take its firing event for a repeat of the earlier one.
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
}

/**
 * Drops the state of incidents whose key can never come back, such as the keys of a deleted rule. Open incidents have to
 * be closed first.
 * @param engine Alert engine.
 * @param userId Owner account.
 * @param keys Rule keys to drop.
 */
export async function forgetIncidents(engine: AlertEngine, userId: string, keys: readonly string[]): Promise<void> {
    for (const key of keys) await engine.discard(userId, key)
}
