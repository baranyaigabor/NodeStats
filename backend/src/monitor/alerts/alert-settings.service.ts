import { BadRequestException, ConflictException, Injectable } from '@nestjs/common'
import {
    DEFAULT_ALERT_NO_DATA,
    HARDWARE_HEALTH_ALERT_RULE_PREFIX,
    SERVER_HOST_ALERT_RULES,
    alertNoDataBehaviorSchema,
    serverHostAlertRuleSchema,
    type AlertNoDataBehavior,
    type AlertSettings,
    type AlertSettingsInput,
    type ServerHostAlertRule,
} from '@fullstack-starter/shared'
import { normalizeAlertPreferences } from '@fullstack-starter/shared/workspace-panel'
import { z } from 'zod'
import { DatabaseService } from '../../database/database.service.js'
import { DEFAULT_TIME_ZONE, isTimeZone } from './time-zone.js'

type SettingsRow = {
    server_evaluation: boolean
    time_zone: string
    preferences: unknown
    no_data: unknown
    revision: number
}
type SavedPreferences = Parameters<typeof normalizeAlertPreferences>[0]
type NoDataOverrides = Partial<Record<ServerHostAlertRule, AlertNoDataBehavior>>

const noDataOverrides = z.partialRecord(serverHostAlertRuleSchema, alertNoDataBehaviorSchema)
const SETTINGS_COLUMNS = 'server_evaluation, time_zone, preferences, no_data, revision'
const DEVICE_ONLY_PREFERENCES = new Set(['mutes'])

function serverPreferences(raw: SavedPreferences): AlertSettings['preferences'] {
    const normalized = normalizeAlertPreferences(raw)
    return Object.fromEntries(
        Object.entries(normalized).filter(([key]) => !DEVICE_ONLY_PREFERENCES.has(key)),
    ) as AlertSettings['preferences']
}

function effectiveNoData(overrides: NoDataOverrides): Record<ServerHostAlertRule, AlertNoDataBehavior> {
    return Object.fromEntries(
        SERVER_HOST_ALERT_RULES.map((rule) => [rule, overrides[rule] ?? DEFAULT_ALERT_NO_DATA[rule]]),
    ) as Record<ServerHostAlertRule, AlertNoDataBehavior>
}

function toSettings(row: SettingsRow | undefined): AlertSettings {
    const overrides = noDataOverrides.catch({}).parse(row?.no_data ?? {})
    return {
        serverEvaluation: row?.server_evaluation ?? false,
        timeZone: row?.time_zone ?? DEFAULT_TIME_ZONE,
        preferences: serverPreferences(row?.preferences as SavedPreferences),
        noData: effectiveNoData(overrides),
        revision: row?.revision ?? 0,
    }
}

/** Account level alert settings: where rules are evaluated, the time zone of quiet hours and the no-data behavior. */
@Injectable()
export class AlertSettingsService {
    constructor(private readonly database: DatabaseService) {}

    /**
     * Reads the settings of an account. An account without a row gets the documented defaults.
     * @param userId Owner account.
     */
    async get(userId: string): Promise<AlertSettings> {
        const { rows } = await this.database.pool.query<SettingsRow>(
            `SELECT ${SETTINGS_COLUMNS} FROM monitor_alert_settings WHERE user_id=$1`,
            [userId],
        )
        return toSettings(rows[0])
    }

    /**
     * Merges a partial update into the stored settings. Disabling server evaluation drops the server side incident
     * state of the host and Prometheus rules without events, so the local evaluator takes the rules over silently.
     * An update that names the `revision` it was built on is applied only while the stored settings still have it,
     * otherwise nothing changes and the caller gets a conflict to read the current settings and try again.
     * @param userId Owner account.
     * @param input Fields to change.
     */
    async update(userId: string, input: AlertSettingsInput): Promise<AlertSettings> {
        if (input.timeZone !== undefined && !isTimeZone(input.timeZone))
            throw new BadRequestException('Choose a valid IANA time zone.')
        const client = await this.database.pool.connect()
        try {
            await client.query('BEGIN')
            const { rows } = await client.query<SettingsRow>(
                `SELECT ${SETTINGS_COLUMNS} FROM monitor_alert_settings WHERE user_id=$1 FOR UPDATE`,
                [userId],
            )
            const previous = toSettings(rows[0])
            if (input.revision !== undefined && input.revision !== previous.revision) {
                throw new ConflictException({
                    message: 'The alert settings changed since they were read. Read them again and retry.',
                    code: 'ALERT_SETTINGS_CONFLICT',
                })
            }
            const overrides = { ...noDataOverrides.catch({}).parse(rows[0]?.no_data ?? {}), ...input.noData }
            const next = {
                serverEvaluation: input.serverEvaluation ?? previous.serverEvaluation,
                timeZone: input.timeZone ?? previous.timeZone,
                preferences: serverPreferences({
                    ...previous.preferences,
                    ...input.preferences,
                } as SavedPreferences),
            }
            const { rows: saved } = await client.query<SettingsRow>(
                `INSERT INTO monitor_alert_settings
                     (user_id, server_evaluation, time_zone, preferences, no_data, revision, next_evaluation_at, updated_at)
                 VALUES ($1,$2,$3,$4,$5,1,now(),now())
                 ON CONFLICT (user_id) DO UPDATE SET
                     server_evaluation = EXCLUDED.server_evaluation, time_zone = EXCLUDED.time_zone,
                     preferences = EXCLUDED.preferences, no_data = EXCLUDED.no_data,
                     revision = monitor_alert_settings.revision + 1,
                     next_evaluation_at = CASE WHEN EXCLUDED.server_evaluation AND NOT monitor_alert_settings.server_evaluation
                                               THEN now() ELSE monitor_alert_settings.next_evaluation_at END,
                     updated_at = now()
                 RETURNING ${SETTINGS_COLUMNS}`,
                [userId, next.serverEvaluation, next.timeZone, next.preferences, overrides],
            )
            if (previous.serverEvaluation && !next.serverEvaluation)
                await client.query(
                    `DELETE FROM monitor_alert_state
                     WHERE user_id=$1 AND (rule_key = ANY($2::text[]) OR rule_key LIKE 'prometheus:%' OR starts_with(rule_key, $3))`,
                    [userId, SERVER_HOST_ALERT_RULES, HARDWARE_HEALTH_ALERT_RULE_PREFIX],
                )
            await client.query('COMMIT')
            return toSettings(saved[0])
        } catch (error) {
            await client.query('ROLLBACK')
            throw error
        } finally {
            client.release()
        }
    }
}
