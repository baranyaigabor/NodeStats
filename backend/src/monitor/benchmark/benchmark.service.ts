import { randomUUID } from 'node:crypto'
import { ConflictException, HttpException, HttpStatus, Injectable, NotFoundException } from '@nestjs/common'
import {
    BENCHMARK_ACTIVE_RUNS_PER_ACCOUNT,
    BENCHMARK_MIN_REST_MS,
    benchmarkBudgetMs,
    benchmarkModeOf,
    compareBenchmarkRuns,
    type BenchmarkComparison,
    type BenchmarkHistory,
    type BenchmarkRequestSettings,
    type BenchmarkRun,
    type BenchmarkStartInput,
    type ControlCommandRequest,
} from '@fullstack-starter/shared'
import { missingRefusal } from '../control/capability-errors.js'
import type { PoolClient } from 'pg'
import { CommandService } from '../control/command-service.js'
import { NodeControlStore } from '../control/node-control-store.js'
import { isActive, requestCancel } from './benchmark-lifecycle.js'
import { BenchmarkSettlement } from './benchmark-settlement.js'
import { BenchmarkStore } from './benchmark-store.js'
import { toBenchmarkRun, toComparable } from './benchmark-view.js'

const CANCEL_KEY_PREFIX = 'cancel-'

function runNotFound(): NotFoundException {
    return new NotFoundException('Benchmark run not found')
}

/**
 * Starts, cancels and reads the benchmark runs of an account. A run is an explicit request of the user: the
 * server supplies the run id, applies the caps, stores the run and hands the command to the control channel,
 * whose capability gate refuses it with the exact reason when the node does not allow benchmarks.
 */
@Injectable()
export class BenchmarkService {
    constructor(
        private readonly store: BenchmarkStore,
        private readonly nodes: NodeControlStore,
        private readonly commands: CommandService,
        private readonly settlement: BenchmarkSettlement,
    ) {}

    /**
     * Queues one run on a node. Repeating a request with the same run id returns the stored run and queues
     * nothing. At most one run is queued or running per node and a limited number per account.
     */
    async start(userId: string, nodeId: string, input: BenchmarkStartInput): Promise<BenchmarkRun> {
        const runId = input.runId ?? randomUUID()
        const settings = input.settings ?? {}
        const { record, created } = await this.store.transaction(async (client) => {
            await this.store.lockAccount(client, userId)
            if (!(await this.nodes.loadForUser(client, userId, nodeId))) throw missingRefusal('Node not found')
            const prior = await this.store.find(client, nodeId, runId)
            if (prior) return { record: prior, created: false }
            await this.requireRest(client, nodeId, settings, new Date())
            if (await this.store.hasActiveOnNode(client, nodeId)) {
                throw new ConflictException({
                    message: 'A benchmark is already queued or running on this node',
                    code: 'BENCHMARK_IN_PROGRESS',
                })
            }
            if ((await this.store.activeCountForUser(client, userId)) >= BENCHMARK_ACTIVE_RUNS_PER_ACCOUNT) {
                throw new HttpException(
                    { message: 'Too many benchmarks are running for this account', code: 'BENCHMARK_LIMIT' },
                    HttpStatus.TOO_MANY_REQUESTS,
                )
            }
            return this.store.insert(client, {
                id: runId,
                userId,
                nodeId,
                requestedSettings: settings,
                maxDurationMs: benchmarkBudgetMs(settings),
                createdAt: new Date(),
            })
        })
        if (!created) return toBenchmarkRun(record)
        const request: ControlCommandRequest = {
            kind: 'runBenchmark',
            args: { runId, ...settings },
        }
        try {
            await this.commands.dispatch(userId, nodeId, request, runId)
        } catch (error) {
            await this.store.remove(this.store.reader, nodeId, runId)
            throw error
        }
        return toBenchmarkRun(record)
    }

    private async requireRest(
        client: PoolClient,
        nodeId: string,
        settings: BenchmarkRequestSettings,
        now: Date,
    ): Promise<void> {
        if (benchmarkModeOf(settings) === 'standard') return
        const last = await this.store.lastLoadFinishedAt(client, nodeId)
        if (!last) return
        const restingMs = BENCHMARK_MIN_REST_MS - (now.getTime() - last.getTime())
        if (restingMs <= 0) return
        throw new ConflictException({
            message: `The machine rests after its last stress or stability run. Try again in ${Math.ceil(restingMs / 60_000)} min`,
            code: 'BENCHMARK_RESTING',
        })
    }

    /**
     * Asks a run to stop. A run no agent holds yet is cancelled at once, a delivered run gets a
     * `cancelBenchmark` command, and a run the agent does not confirm within the grace period is settled as
     * cancelled without confirmation. Cancelling a finished run changes nothing.
     */
    async cancel(userId: string, nodeId: string, runId: string): Promise<BenchmarkRun> {
        const now = new Date()
        const run = await this.store.transaction(async (client) => {
            const found = await this.store.find(client, nodeId, runId, true)
            if (!found || found.userId !== userId) throw runNotFound()
            const patch = requestCancel(found, now)
            if (patch) await this.store.update(client, nodeId, runId, patch)
            return { ...found, ...patch }
        })
        if (isActive(run.status)) await this.stop(userId, nodeId, runId, now)
        return this.get(userId, nodeId, runId)
    }

    private async stop(userId: string, nodeId: string, runId: string, now: Date): Promise<void> {
        if (await this.commands.cancelQueued(userId, nodeId, runId, 'cancelledByUser')) {
            await this.settlement.settleOne(nodeId, runId, now)
            return
        }
        try {
            await this.commands.dispatch(
                userId,
                nodeId,
                { kind: 'cancelBenchmark', args: { runId } },
                `${CANCEL_KEY_PREFIX}${runId}`,
            )
        } catch (error) {
            if (!(error instanceof HttpException)) throw error
        }
    }

    /** The newest runs of a node, newest first. */
    async history(userId: string, nodeId: string): Promise<BenchmarkHistory> {
        if (!(await this.nodes.loadForUser(this.store.reader, userId, nodeId))) throw missingRefusal('Node not found')
        const runs = await this.store.list(this.store.reader, userId, nodeId)
        return { runs: runs.map(toBenchmarkRun) }
    }

    /** One run of the account. */
    async get(userId: string, nodeId: string, runId: string): Promise<BenchmarkRun> {
        const run = await this.store.findForUser(this.store.reader, userId, nodeId, runId)
        if (!run) throw runNotFound()
        return toBenchmarkRun(run)
    }

    /** Lines up the results of runs of the account, across nodes or within one node. */
    async compare(userId: string, runIds: readonly string[]): Promise<BenchmarkComparison> {
        const found = await this.store.named(this.store.reader, userId, runIds)
        const byId = new Map(found.map((entry) => [entry.run.id, entry]))
        const runs = [...new Set(runIds)].map((id) => {
            const entry = byId.get(id)
            if (!entry) throw runNotFound()
            return toComparable(entry.run, entry.nodeName)
        })
        return compareBenchmarkRuns(runs)
    }
}
