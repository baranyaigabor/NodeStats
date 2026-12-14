import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common'
import type { PoolClient } from 'pg'
import { DatabaseService } from '../database/database.service.js'
import { retentionPolicyFromEnvironment, tierCutoffs, type RetentionPolicy } from './rollup/retention-policy.js'
import { rollupSteps, type RollupStep } from './rollup/rollup-steps.js'

/** Advisory lock that lets only one worker run a retention transaction at a time. */
export const RETENTION_LOCK_ID = 519250022

const IDLE_DELAY_MS = 60_000
const BUSY_DELAY_MS = 250

/**
 * Background worker that keeps the three time series tiers: raw samples in the hot window, 1 minute
 * buckets in the warm window and 1 hour buckets in the cold window.
 *
 * Every step is its own transaction that first takes {@link RETENTION_LOCK_ID}. A transfer deletes its
 * source rows and merges them into the next tier in that one transaction, so it either happens
 * completely or not at all, and running it again never counts a sample twice.
 */
@Injectable()
export class RetentionService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(RetentionService.name)
    private readonly policy: RetentionPolicy = retentionPolicyFromEnvironment(process.env)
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
        let next = IDLE_DELAY_MS
        try {
            if (await this.compact()) next = BUSY_DELAY_MS
        } catch (error) {
            this.logger.error(
                'Telemetry retention will retry in one minute',
                error instanceof Error ? error.stack : undefined,
            )
        } finally {
            if (!this.stopping) this.timer = setTimeout(() => void this.schedule(), next).unref()
        }
    }

    /**
     * Runs one bounded pass over every retention step.
     * @param now Instant that the tier boundaries are computed from.
     * @param policy Retention windows to apply.
     * @returns True when any step moved or deleted rows, so another pass should follow soon.
     */
    async compact(now: Date = new Date(), policy: RetentionPolicy = this.policy): Promise<boolean> {
        const cutoffs = tierCutoffs(policy, now.getTime())
        let advanced = false
        for (const step of rollupSteps) {
            if ((await this.runLocked(step, cutoffs)) > 0) advanced = true
        }
        return advanced
    }

    private async runLocked(step: RollupStep, cutoffs: ReturnType<typeof tierCutoffs>): Promise<number> {
        const client = await this.database.pool.connect()
        try {
            await client.query('BEGIN')
            const worked = (await this.tryLock(client)) ? await step(client, cutoffs) : 0
            await client.query('COMMIT')
            return worked
        } catch (error) {
            await client
                .query('ROLLBACK')
                .catch((rollbackError: unknown) =>
                    this.logger.error('Retention rollback failed', String(rollbackError)),
                )
            throw error
        } finally {
            client.release()
        }
    }

    private async tryLock(client: PoolClient): Promise<boolean> {
        const {
            rows: [lock],
        } = await client.query<{ acquired: boolean }>('SELECT pg_try_advisory_xact_lock($1) AS acquired', [
            RETENTION_LOCK_ID,
        ])
        return lock.acquired
    }
}
