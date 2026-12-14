import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common'
import { z } from 'zod'
import type { SupportedCommandKind } from '@fullstack-starter/shared'
import type { PoolClient } from 'pg'
import { CommandOutputRegistry, type CommandOutputHandler, type FinishedCommand } from '../control/command-output.js'
import {
    carryRetryResults,
    changedItems,
    isActive,
    settleFromCommand,
    settleFromOutcome,
    type CleanupCommand,
    type JobSettlement,
} from './cleanup-lifecycle.js'
import { outcomeOf } from './cleanup-report.js'
import { CleanupStore, type StoredJob } from './cleanup-store.js'

const JobIdSchema = z.uuid()

/** Cadence at which active jobs are compared with the state of their commands. */
export const CLEANUP_SETTLEMENT_INTERVAL_MS = 2_000

/** Largest number of active jobs one pass looks at. */
export const CLEANUP_SETTLEMENT_BATCH = 200

/**
 * Brings the stored jobs in line with what the control channel and the agent reported. The report that
 * arrives with the command result gives every item its result (as text the server parses, or as the structured
 * outcome an agent may send), the state of the command (timeout, expiry,
 * restart) settles a job whose outcome never came, and the lifecycle does both under a row lock, so any
 * instance may settle any job with the same result.
 *
 * A finished retry hands its results to the job it retried, so the original shows the final state of every
 * item and the history stays traceable per item.
 */
@Injectable()
export class CleanupSettlement implements CommandOutputHandler, OnModuleInit, OnModuleDestroy {
    readonly kinds: readonly SupportedCommandKind[] = ['cleanup']

    private readonly logger = new Logger(CleanupSettlement.name)
    private timer: NodeJS.Timeout | undefined
    private running = false

    constructor(
        private readonly store: CleanupStore,
        private readonly outputs: CommandOutputRegistry,
    ) {}

    onModuleInit(): void {
        this.outputs.register(this)
        this.timer = setInterval(() => void this.pass(), CLEANUP_SETTLEMENT_INTERVAL_MS)
        this.timer.unref()
    }

    onModuleDestroy(): void {
        if (this.timer) clearInterval(this.timer)
    }

    async handle(client: PoolClient, { record, output, logs }: FinishedCommand): Promise<void> {
        const jobId = JobIdSchema.safeParse(record.requestKey)
        if (record.kind !== 'cleanup' || !jobId.success) return
        const stored = await this.store.load(client, record.nodeId, jobId.data, true)
        if (!stored) return
        const now = new Date()
        const errorCode = record.result?.error?.code ?? null
        const errorMessage = record.result?.error?.message ?? null
        const outcome = outcomeOf(
            {
                state: record.state,
                failureCode: record.failureCode,
                errorCode,
                errorMessage,
                logs,
                structured: output?.cleanup,
            },
            stored.items,
            stored.job.mode === 'dryRun',
        )
        const fromOutcome = outcome ? settleFromOutcome(stored.job, stored.items, outcome, now) : null
        const command: CleanupCommand = {
            state: record.state,
            failureCode: record.failureCode,
            errorCode,
            errorMessage,
            startedAt: record.startedAt,
            ackedAt: record.ackedAt,
        }
        await this.apply(client, stored, fromOutcome ?? settleFromCommand(stored.job, stored.items, command, now))
    }

    private async pass(): Promise<void> {
        if (this.running) return
        this.running = true
        try {
            await this.settleActive(new Date())
        } catch (error) {
            this.logger.warn(`Cleanup settlement failed: ${error instanceof Error ? error.message : 'unknown error'}`)
        } finally {
            this.running = false
        }
    }

    /**
     * Settles every active job from the state of its command and the clock.
     *
     * @returns The number of jobs that changed.
     */
    async settleActive(now: Date): Promise<number> {
        const active = await this.store.active(this.store.reader, CLEANUP_SETTLEMENT_BATCH)
        let changed = 0
        for (const { job } of active) {
            if (await this.settleOne(job.nodeId, job.id, now)) changed += 1
        }
        return changed
    }

    /** Settles one job from the state of its command. Returns `true` when the job changed. */
    settleOne(nodeId: string, jobId: string, now: Date): Promise<boolean> {
        return this.store.transaction(async (client) => {
            const stored = await this.store.load(client, nodeId, jobId, true)
            if (!stored) return false
            const command = await this.store.commandOf(client, nodeId, jobId)
            return this.apply(client, stored, settleFromCommand(stored.job, stored.items, command, now))
        })
    }

    private async apply(client: PoolClient, stored: StoredJob, settlement: JobSettlement | null): Promise<boolean> {
        if (!settlement) return false
        const { job, items } = stored
        await this.store.updateJob(client, job.nodeId, job.id, settlement.patch)
        await this.store.updateItems(client, job.nodeId, job.id, changedItems(items, settlement.items))
        const status = settlement.patch.status ?? job.status
        if (job.retryOf && !isActive(status)) await this.carryToSource(client, stored, settlement)
        await this.store.trim(client, job.nodeId)
        return true
    }

    private async carryToSource(client: PoolClient, stored: StoredJob, settlement: JobSettlement): Promise<void> {
        const { job } = stored
        const source = await this.store.load(client, job.nodeId, job.retryOf!, true)
        if (!source) return
        const carried = carryRetryResults(source.job, source.items, settlement.items)
        if (!carried) return
        await this.store.updateJob(client, job.nodeId, source.job.id, carried.patch)
        await this.store.updateItems(client, job.nodeId, source.job.id, changedItems(source.items, carried.items))
    }
}
