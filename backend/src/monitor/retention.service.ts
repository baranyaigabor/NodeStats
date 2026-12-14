import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common'
import { DatabaseService } from '../database/database.service.js'

@Injectable()
export class RetentionService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(RetentionService.name)
    private timer?: NodeJS.Timeout
    private stopping = false
    constructor(private readonly database: DatabaseService) {}

    onModuleInit() {
        void this.schedule()
    }

    onModuleDestroy() {
        this.stopping = true
        clearTimeout(this.timer)
    }

    private async schedule() {
        let next = 60_000
        try {
            if (await this.compact()) next = 250
        } catch (error) {
            this.logger.error(
                'Telemetry retention will retry in one minute',
                error instanceof Error ? error.stack : undefined,
            )
        } finally {
            if (!this.stopping) this.timer = setTimeout(() => void this.schedule(), next).unref()
        }
    }

    async compact() {
        const client = await this.database.pool.connect()
        try {
            await client.query('BEGIN')
            const {
                rows: [lock],
            } = await client.query('SELECT pg_try_advisory_xact_lock(519250022) AS acquired')
            let advanced = false
            if (lock.acquired) {
                await client.query('DELETE FROM monitor_pair WHERE expires_at<=now()')
                await client.query("DELETE FROM monitor_minute WHERE at < now()-interval '30 days'")
                await client.query("DELETE FROM monitor_sample WHERE at < now()-interval '30 days'")
                await client.query("DELETE FROM monitor_alert_mute WHERE muted_until < now()-interval '1 day'")
                await client.query(
                    `DELETE FROM monitor_alert_event WHERE id IN (
                         SELECT id FROM monitor_alert_event WHERE occurred_at < now()-interval '30 days'
                         ORDER BY occurred_at LIMIT 1000
                     )`,
                )
                // Move complete UTC minutes atomically so a history query never double-counts a sample.
                const result = await client.query(`
                    WITH oldest AS (
                        SELECT node_id,date_trunc('minute',at) AS minute FROM monitor_sample
                        WHERE at < date_trunc('minute',now()-interval '24 hours') ORDER BY at LIMIT 1
                    ), expired AS (
                        DELETE FROM monitor_sample s USING oldest
                        WHERE s.node_id=oldest.node_id AND s.at < least(oldest.minute+interval '5 minutes',date_trunc('minute',now()-interval '24 hours'))
                        RETURNING s.node_id,s.at,s.readings
                    ), aggregates AS (
                        SELECT node_id,date_trunc('minute',at) AS minute,r.key,
                            jsonb_build_array(sum(r.value::float8),count(*),min(r.value::float8),max(r.value::float8)) AS stats
                        FROM expired CROSS JOIN LATERAL jsonb_each_text(readings) r
                        GROUP BY node_id,minute,r.key
                    )
                    INSERT INTO monitor_minute(node_id,at,statistics)
                    SELECT node_id,minute,jsonb_object_agg(key,stats) FROM aggregates GROUP BY node_id,minute
                `)
                advanced = (result.rowCount ?? 0) > 0
            }
            await client.query('COMMIT')
            return advanced
        } catch (error) {
            await client.query('ROLLBACK')
            throw error
        } finally {
            client.release()
        }
    }
}
