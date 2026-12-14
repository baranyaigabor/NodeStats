import { createHash } from 'node:crypto'
import { alertMuteScopeSchema } from '@fullstack-starter/shared'
import { normalizeAlertPreferences } from '@fullstack-starter/shared/workspace-panel'
import type { AlertClient, AlertContext, AlertEventRecord, AlertRecipient } from './alert-types.js'
import { DEFAULT_TIME_ZONE } from './time-zone.js'

type SavedPreferences = Parameters<typeof normalizeAlertPreferences>[0]
type SettingsRow = { preferences: SavedPreferences; time_zone: string }
type MuteRow = { scope: unknown; muted_until: Date }
type ChannelRow = { channel: string; destination: string; excluded_node_ids: string[] }

/**
 * Fingerprints a stored destination so a queued delivery can detect that the destination was replaced or revoked.
 * @param destination Encrypted destination as stored.
 */
export function destinationFingerprint(destination: string): string {
    return createHash('sha256').update(destination).digest('hex')
}

/**
 * Loads everything the delivery decision needs: preferences, the active mutes and the enabled channels.
 * @param client Database client.
 * @param userId Owner account.
 */
export async function loadContext(client: AlertClient, userId: string): Promise<AlertContext> {
    const settings = await client.query<SettingsRow>(
        'SELECT preferences, time_zone FROM monitor_alert_settings WHERE user_id=$1',
        [userId],
    )
    const mutes = await client.query<MuteRow>(
        'SELECT scope, muted_until FROM monitor_alert_mute WHERE user_id=$1 AND muted_until>now()',
        [userId],
    )
    const channels = await client.query<ChannelRow>(
        'SELECT channel, destination, excluded_node_ids FROM monitor_notification_channel WHERE user_id=$1 AND enabled',
        [userId],
    )
    const recipients: AlertRecipient[] = channels.rows.map((row) => ({
        channel: row.channel,
        fingerprint: destinationFingerprint(row.destination),
        excludedNodeIds: new Set(row.excluded_node_ids.map((id) => id.toLowerCase())),
    }))
    return {
        preferences: normalizeAlertPreferences(settings.rows[0]?.preferences),
        timeZone: settings.rows[0]?.time_zone ?? DEFAULT_TIME_ZONE,
        mutes: mutes.rows.flatMap((row) => {
            const scope = alertMuteScopeSchema.safeParse(row.scope)
            return scope.success ? [{ scope: scope.data, mutedUntil: row.muted_until.getTime() }] : []
        }),
        recipients,
    }
}

/**
 * Inserts an event unless an event with the same idempotency key already exists.
 * @param client Client inside an open transaction.
 * @param event Event to record.
 * @returns The id of the new event, or null when the transition was already recorded.
 */
export async function insertEvent(client: AlertClient, event: Omit<AlertEventRecord, 'id'>): Promise<string | null> {
    const { rows } = await client.query<{ id: string }>(
        `INSERT INTO monitor_alert_event
             (user_id, node_id, node_name, rule_key, episode, transition, reason, idempotency_key, occurred_at, title,
              body, suppressed_reason, data)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         ON CONFLICT (user_id, idempotency_key) DO NOTHING
         RETURNING id`,
        [
            event.userId,
            event.nodeId,
            event.nodeName,
            event.rule,
            event.episode,
            event.transition,
            event.reason,
            event.idempotencyKey,
            new Date(event.occurredAt),
            event.title,
            event.body,
            event.suppressedReason,
            event.data ?? null,
        ],
    )
    return rows[0]?.id ?? null
}

/**
 * Queues one delivery per enabled channel that did not exclude the node.
 * @param client Client inside an open transaction.
 * @param userId Owner account.
 * @param eventId Event to deliver.
 * @param nodeId Node of the incident, used for the per channel exclusions.
 * @param recipients Enabled channels with their destination fingerprints.
 * @returns The number of queued deliveries.
 */
export async function enqueueDeliveries(
    client: AlertClient,
    userId: string,
    eventId: string,
    nodeId: string | null,
    recipients: readonly AlertRecipient[],
): Promise<number> {
    const selected = recipients.filter((recipient) => !nodeId || !recipient.excludedNodeIds.has(nodeId.toLowerCase()))
    if (!selected.length) return 0
    await client.query(
        `INSERT INTO monitor_alert_delivery (event_id, user_id, channel, destination_fingerprint)
         SELECT $1, $2, t.channel, t.fingerprint FROM unnest($3::text[], $4::text[]) AS t(channel, fingerprint)
         ON CONFLICT DO NOTHING`,
        [eventId, userId, selected.map(({ channel }) => channel), selected.map(({ fingerprint }) => fingerprint)],
    )
    return selected.length
}
