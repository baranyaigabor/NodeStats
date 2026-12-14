import { BadRequestException, Injectable } from '@nestjs/common'
import {
    MEMORY_GROWTH_DEFAULTS,
    memoryGrowthConfigInputSchema,
    memoryGrowthConfigSchema,
    type MemoryGrowthConfig,
    type MemoryGrowthConfigInput,
} from '@fullstack-starter/shared'
import { DatabaseService } from '../../database/database.service.js'
import { AlertEngine } from '../alerts/alert-engine.js'
import { MemoryHistory } from './memory-history.js'
import { retentionCoversWindow } from './memory-history-policy.js'
import { closingTargets, openMemoryIncidents } from './memory-incidents.js'

/** Row of the stored rule as the detector claims it. */
export type StoredMemoryRule = {
    user_id: string
    enabled: boolean
    window_hours: number
    min_r_squared: number
    min_growth_bytes_per_hour: number
    min_samples: number
    min_coverage: number
    confirm_minutes: number
    no_data: string
}

export const RULE_COLUMNS =
    'enabled, window_hours, min_r_squared, min_growth_bytes_per_hour, min_samples, min_coverage, confirm_minutes, no_data'

const DISABLED_DETAIL = 'Alert rule disabled.'

/**
 * Converts a stored rule row into the public settings.
 * @param row Stored rule.
 */
export function toMemoryGrowthConfig(row: Omit<StoredMemoryRule, 'user_id'>): MemoryGrowthConfig {
    return memoryGrowthConfigSchema.parse({
        enabled: row.enabled,
        windowHours: row.window_hours,
        minRSquared: row.min_r_squared,
        minGrowthBytesPerHour: row.min_growth_bytes_per_hour,
        minSamples: row.min_samples,
        minCoverage: row.min_coverage,
        confirmMinutes: row.confirm_minutes,
        noData: row.no_data,
    })
}

/** Reads and changes the memory growth rule of an account. An account without a stored rule has the defaults. */
@Injectable()
export class AnomalyRulesService {
    constructor(
        private readonly database: DatabaseService,
        private readonly engine: AlertEngine,
        private readonly history: MemoryHistory,
    ) {}

    /**
     * Returns the rule settings of an account.
     * @param userId Owner account.
     */
    async get(userId: string): Promise<MemoryGrowthConfig> {
        const { rows } = await this.database.pool.query<StoredMemoryRule>(
            `SELECT ${RULE_COLUMNS} FROM monitor_anomaly_rule WHERE user_id=$1`,
            [userId],
        )
        return rows[0] ? toMemoryGrowthConfig(rows[0]) : { ...MEMORY_GROWTH_DEFAULTS }
    }

    /**
     * Merges a partial update into the rule. Disabling the rule closes its open incidents with a recorded recovery.
     * @param userId Owner account.
     * @param input Fields to change.
     */
    async update(userId: string, input: MemoryGrowthConfigInput): Promise<MemoryGrowthConfig> {
        const patch = memoryGrowthConfigInputSchema.safeParse(input)
        if (!patch.success) throw new BadRequestException(patch.error.issues[0]?.message ?? 'Invalid rule.')
        const merged = memoryGrowthConfigSchema.safeParse({ ...(await this.get(userId)), ...patch.data })
        if (!merged.success) throw new BadRequestException(merged.error.issues[0]?.message ?? 'Invalid rule.')
        const config = merged.data
        if (!retentionCoversWindow(this.history.policy, config.windowHours))
            throw new BadRequestException('The memory history is not kept long enough for this window.')
        await this.save(userId, config)
        if (!config.enabled) await this.closeOpenIncidents(userId)
        return config
    }

    private async save(userId: string, config: MemoryGrowthConfig): Promise<void> {
        await this.database.pool.query(
            `INSERT INTO monitor_anomaly_rule
                 (user_id, ${RULE_COLUMNS}, next_evaluation_at, updated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now(), now())
             ON CONFLICT (user_id) DO UPDATE SET
                 enabled=EXCLUDED.enabled, window_hours=EXCLUDED.window_hours, min_r_squared=EXCLUDED.min_r_squared,
                 min_growth_bytes_per_hour=EXCLUDED.min_growth_bytes_per_hour, min_samples=EXCLUDED.min_samples,
                 min_coverage=EXCLUDED.min_coverage, confirm_minutes=EXCLUDED.confirm_minutes,
                 no_data=EXCLUDED.no_data, next_evaluation_at=now(), updated_at=now()`,
            [
                userId,
                config.enabled,
                config.windowHours,
                config.minRSquared,
                config.minGrowthBytesPerHour,
                config.minSamples,
                config.minCoverage,
                config.confirmMinutes,
                config.noData,
            ],
        )
    }

    private async closeOpenIncidents(userId: string): Promise<void> {
        const incidents = await openMemoryIncidents(this.database.pool, userId)
        if (incidents.length) await this.engine.apply(userId, closingTargets(incidents, DISABLED_DETAIL), Date.now())
    }
}
