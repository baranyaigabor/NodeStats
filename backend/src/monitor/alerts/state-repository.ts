import type { AlertState } from '@fullstack-starter/shared'
import { ACCOUNT_NODE_KEY, type AlertClient, type AlertTarget, type StoredAlertState } from './alert-types.js'
import type { AlertMachineState, ObservationKind } from './state-machine.js'

type StateRow = {
    rule_key: string
    node_key: string
    state: AlertState
    episode: number
    pending_ms: number
    last_observed_at: Date | null
    last_kind: ObservationKind | null
    last_known_at: Date | null
    since: Date | null
    last_value: number | null
    detail: string | null
    announced_episode: number
    last_notified_at: Date | null
    snoozed_until: Date | null
}

export type LockedState = { target: AlertTarget; stored: StoredAlertState }

const toMs = (value: Date | null) => (value ? value.getTime() : null)
const toDate = (value: number | null) => (value === null ? null : new Date(value))

/**
 * Builds the map key of a rule and node pair.
 * @param rule Rule key.
 * @param nodeId Node id or null for account level incidents.
 */
export function stateKey(rule: string, nodeId: string | null): string {
    return rule + '\u0000' + (nodeId ?? ACCOUNT_NODE_KEY)
}

function toStored(row: StateRow): StoredAlertState {
    const machine: AlertMachineState = {
        state: row.state,
        episode: row.episode,
        pendingMs: row.pending_ms,
        lastObservedAt: toMs(row.last_observed_at),
        lastKind: row.last_kind,
        lastKnownAt: toMs(row.last_known_at),
        since: toMs(row.since),
        lastValue: row.last_value,
    }
    return {
        machine,
        announcedEpisode: row.announced_episode,
        lastNotifiedAt: toMs(row.last_notified_at),
        snoozedUntil: toMs(row.snoozed_until),
        detail: row.detail,
    }
}

/**
 * Creates the missing state rows of the targets and locks every row of them in a stable order, so concurrent workers
 * serialize per incident and always read the state the previous worker committed.
 * @param client Client inside an open transaction.
 * @param userId Owner account.
 * @param targets Rules and nodes about to be evaluated.
 */
export async function lockStates(
    client: AlertClient,
    userId: string,
    targets: readonly AlertTarget[],
): Promise<LockedState[]> {
    if (!targets.length) return []
    const rules = targets.map(({ rule }) => rule)
    const nodeKeys = targets.map(({ nodeId }) => nodeId ?? ACCOUNT_NODE_KEY)
    const nodeIds = targets.map(({ nodeId }) => nodeId)
    await client.query(
        `INSERT INTO monitor_alert_state (user_id, rule_key, node_key, node_id)
         SELECT $1, t.rule_key, t.node_key, t.node_id
         FROM unnest($2::text[], $3::text[], $4::uuid[]) AS t(rule_key, node_key, node_id)
         ON CONFLICT DO NOTHING`,
        [userId, rules, nodeKeys, nodeIds],
    )
    const { rows } = await client.query<StateRow>(
        `SELECT s.rule_key, s.node_key, s.state, s.episode, s.pending_ms, s.last_observed_at, s.last_kind,
                s.last_known_at, s.since, s.last_value, s.detail, s.announced_episode, s.last_notified_at,
                s.snoozed_until
         FROM monitor_alert_state s
         JOIN unnest($2::text[], $3::text[]) AS t(rule_key, node_key)
           ON t.rule_key = s.rule_key AND t.node_key = s.node_key
         WHERE s.user_id = $1
         ORDER BY s.rule_key, s.node_key
         FOR UPDATE OF s`,
        [userId, rules, nodeKeys],
    )
    const stored = new Map(rows.map((row) => [stateKey(row.rule_key, row.node_key), toStored(row)]))
    return targets.flatMap((target) => {
        const found = stored.get(stateKey(target.rule, target.nodeId))
        return found ? [{ target, stored: found }] : []
    })
}

export type StateWrite = {
    target: AlertTarget
    stored: StoredAlertState
}

/**
 * Persists the changed states of one evaluation with a single statement.
 * @param client Client inside an open transaction.
 * @param userId Owner account.
 * @param writes Final state of every row that has to be written.
 */
export async function saveStates(client: AlertClient, userId: string, writes: readonly StateWrite[]): Promise<void> {
    if (!writes.length) return
    const column = <T>(pick: (write: StateWrite) => T) => writes.map(pick)
    await client.query(
        `UPDATE monitor_alert_state s SET
             state = v.state, episode = v.episode, pending_ms = v.pending_ms,
             last_observed_at = v.last_observed_at, last_kind = v.last_kind, last_known_at = v.last_known_at,
             since = v.since, last_value = v.last_value, detail = v.detail,
             announced_episode = v.announced_episode, last_notified_at = v.last_notified_at,
             snoozed_until = v.snoozed_until, updated_at = now()
         FROM unnest(
             $2::text[], $3::text[], $4::text[], $5::int[], $6::int[], $7::timestamptz[], $8::text[],
             $9::timestamptz[], $10::timestamptz[], $11::float8[], $12::text[], $13::int[], $14::timestamptz[],
             $15::timestamptz[]
         ) AS v(rule_key, node_key, state, episode, pending_ms, last_observed_at, last_kind, last_known_at, since,
                last_value, detail, announced_episode, last_notified_at, snoozed_until)
         WHERE s.user_id = $1 AND s.rule_key = v.rule_key AND s.node_key = v.node_key`,
        [
            userId,
            column(({ target }) => target.rule),
            column(({ target }) => target.nodeId ?? ACCOUNT_NODE_KEY),
            column(({ stored }) => stored.machine.state),
            column(({ stored }) => stored.machine.episode),
            column(({ stored }) => stored.machine.pendingMs),
            column(({ stored }) => toDate(stored.machine.lastObservedAt)),
            column(({ stored }) => stored.machine.lastKind),
            column(({ stored }) => toDate(stored.machine.lastKnownAt)),
            column(({ stored }) => toDate(stored.machine.since)),
            column(({ stored }) => stored.machine.lastValue),
            column(({ stored }) => stored.detail),
            column(({ stored }) => stored.announcedEpisode),
            column(({ stored }) => toDate(stored.lastNotifiedAt)),
            column(({ stored }) => toDate(stored.snoozedUntil)),
        ],
    )
}

/**
 * Tells whether an evaluation changed anything worth writing. Steady healthy rows are not rewritten every tick.
 * @param before State before the evaluation.
 * @param after State after the evaluation.
 */
export function needsWrite(before: StoredAlertState, after: StoredAlertState): boolean {
    const a = before.machine
    const b = after.machine
    return (
        a.state !== b.state ||
        a.episode !== b.episode ||
        a.pendingMs !== b.pendingMs ||
        a.lastKind !== b.lastKind ||
        (b.state === 'firing' && a.lastValue !== b.lastValue) ||
        before.announcedEpisode !== after.announcedEpisode ||
        before.lastNotifiedAt !== after.lastNotifiedAt ||
        before.snoozedUntil !== after.snoozedUntil
    )
}

/**
 * Removes every incident of one rule, used when a rule is deleted or its definition changes.
 * @param client Database client.
 * @param userId Owner account.
 * @param rule Rule key.
 */
export async function discardRuleStates(client: AlertClient, userId: string, rule: string): Promise<void> {
    await client.query('DELETE FROM monitor_alert_state WHERE user_id=$1 AND rule_key=$2', [userId, rule])
}
