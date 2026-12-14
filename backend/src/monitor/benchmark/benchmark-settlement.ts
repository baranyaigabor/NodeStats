import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common'
import {
    BenchmarkRunReportSchema,
    RunBenchmarkArgsSchema,
    type BenchmarkRunReport,
    type SupportedCommandKind,
} from '@fullstack-starter/shared'
import type { PoolClient } from 'pg'
import { CommandOutputRegistry, type CommandOutputHandler, type FinishedCommand } from '../control/command-output.js'
import {
    settleFromCommand,
    settleFromReport,
    type BenchmarkRunRecord,
    type RunCommand,
    type RunPatch,
} from './benchmark-lifecycle.js'
import { BenchmarkStore } from './benchmark-store.js'

/** Cadence at which active runs are compared with the state of their commands. */
export const SETTLEMENT_INTERVAL_MS = 2_000

/** Largest number of active runs one pass looks at. */
export const SETTLEMENT_BATCH = 200

/**
 * Brings the stored runs in line with what the control channel and the agent reported. A run settles from
 * three sources: the report that arrives with the command result, the `benchmark` section of a later sample,
 * and the state of its command (timeout, expiry, restart) on a periodic pass. All three go through the pure
 * lifecycle under a row lock, so any instance may settle any run and the outcome is the same.
 *
 * It is also the output handler of `runBenchmark`: a missing or malformed report is not an error there, the
 * periodic pass then maps the state of the command to a failure with its reason.
 */
@Injectable()
export class BenchmarkSettlement implements CommandOutputHandler, OnModuleInit, OnModuleDestroy {
    readonly kinds: readonly SupportedCommandKind[] = ['runBenchmark']

    private readonly logger = new Logger(BenchmarkSettlement.name)
    private timer: NodeJS.Timeout | undefined
    private running = false

    constructor(
        private readonly store: BenchmarkStore,
        private readonly outputs: CommandOutputRegistry,
    ) {}

    onModuleInit(): void {
        this.outputs.register(this)
        this.timer = setInterval(() => void this.pass(), SETTLEMENT_INTERVAL_MS)
        this.timer.unref()
    }

    onModuleDestroy(): void {
        if (this.timer) clearInterval(this.timer)
    }

    async handle(client: PoolClient, { record, output }: FinishedCommand): Promise<void> {
        if (record.kind !== 'runBenchmark') return
        const now = new Date()
        const report = BenchmarkRunReportSchema.safeParse(output?.benchmark)
        if (report.success && report.data.runId === record.args.runId) {
            await this.acceptReport(client, record.nodeId, report.data, now)
            return
        }
        const run = await this.store.find(client, record.nodeId, record.args.runId, true)
        if (!run) return
        const command: RunCommand = {
            state: record.state,
            failureCode: record.failureCode,
            errorMessage: record.result?.error?.message ?? null,
            startedAt: record.startedAt,
            ackedAt: record.ackedAt,
            finishedAt: record.finishedAt,
            reportRejected: output?.benchmark !== undefined,
        }
        await this.apply(client, run, settleFromCommand(run, command, now))
    }

    private async pass(): Promise<void> {
        if (this.running) return
        this.running = true
        try {
            await this.settleActive(new Date())
        } catch (error) {
            this.logger.warn(`Benchmark settlement failed: ${error instanceof Error ? error.message : 'unknown error'}`)
        } finally {
            this.running = false
        }
    }

    /**
     * Settles every active run from the state of its command and the clock.
     *
     * @returns The number of runs that changed.
     */
    async settleActive(now: Date): Promise<number> {
        const active = await this.store.active(this.store.reader, SETTLEMENT_BATCH)
        let changed = 0
        for (const { run } of active) {
            if (await this.settleOne(run.nodeId, run.id, now)) changed += 1
        }
        return changed
    }

    /** Settles one run from the state of its command. Returns `true` when the run changed. */
    settleOne(nodeId: string, runId: string, now: Date): Promise<boolean> {
        return this.store.transaction(async (client) => {
            const run = await this.store.find(client, nodeId, runId, true)
            if (!run) return false
            const command = await this.store.commandOf(client, nodeId, runId)
            return this.apply(client, run, settleFromCommand(run, command, now))
        })
    }

    /**
     * Settles a run from a report of the agent, inside the transaction of the caller. A report whose run id is
     * not one the server hands out, such as a run started on the command line, matches no run.
     *
     * @returns `true` when the report changed the run.
     */
    async acceptReport(client: PoolClient, nodeId: string, report: BenchmarkRunReport, now: Date): Promise<boolean> {
        if (!RunBenchmarkArgsSchema.shape.runId.safeParse(report.runId).success) return false
        const run = await this.store.find(client, nodeId, report.runId, true)
        if (!run) return false
        return this.apply(client, run, settleFromReport(run, report, now))
    }

    private async apply(client: PoolClient, run: BenchmarkRunRecord, patch: RunPatch | null): Promise<boolean> {
        if (!patch) return false
        await this.store.update(client, run.nodeId, run.id, patch)
        await this.store.trim(client, run.nodeId)
        return true
    }
}
