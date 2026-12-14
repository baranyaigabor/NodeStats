import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common'
import type { PoolClient } from 'pg'
import { DatabaseService } from '../../database/database.service.js'
import { NIL_UUID, scanNodes, type ScannedNode } from './energy-store.js'
import { trackNode } from './energy-tracker.js'

const IDLE_DELAY_MS = 30_000
const BUSY_DELAY_MS = 100
const NODE_BATCH = 50
const CHUNKS_PER_NODE = 20

/**
 * Background worker that turns the stored power readings of every node into hourly energy.
 *
 * It walks the nodes in id order in bounded batches. Each node is accounted in its own transaction under the node's
 * advisory lock, so several workers can run side by side and a node is never accounted twice. A failing node is
 * logged and skipped, and the next pass retries it from its cursor.
 */
@Injectable()
export class EnergyWorkerService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(EnergyWorkerService.name)
    private timer?: NodeJS.Timeout
    private stopping = false
    private afterId = NIL_UUID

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
            if (await this.runBatch()) next = BUSY_DELAY_MS
        } catch (error) {
            this.logger.error('Energy accounting will retry', error instanceof Error ? error.stack : undefined)
        } finally {
            if (!this.stopping) this.timer = setTimeout(() => void this.schedule(), next).unref()
        }
    }

    /**
     * Accounts the next batch of nodes.
     * @param nowMs Current time in epoch milliseconds.
     * @returns True when more nodes are waiting in the current round.
     */
    async runBatch(nowMs: number = Date.now()): Promise<boolean> {
        const client = await this.database.pool.connect()
        let nodes: ScannedNode[]
        try {
            nodes = await scanNodes(client, this.afterId, NODE_BATCH)
        } finally {
            client.release()
        }
        if (nodes.length === 0) {
            this.afterId = NIL_UUID
            return false
        }
        this.afterId = nodes[nodes.length - 1].id
        for (const node of nodes) await this.trackWithRetries(node, nowMs)
        return nodes.length === NODE_BATCH
    }

    /**
     * Accounts every node once, however many batches that takes.
     * @param nowMs Current time in epoch milliseconds.
     */
    async runRound(nowMs: number = Date.now()): Promise<void> {
        this.afterId = NIL_UUID
        let more = true
        while (more) more = await this.runBatch(nowMs)
    }

    private async trackWithRetries(node: ScannedNode, nowMs: number): Promise<void> {
        try {
            for (let chunk = 0; chunk < CHUNKS_PER_NODE; chunk++) {
                if (!(await this.inTransaction((client) => trackNode(client, node, nowMs)))) return
            }
        } catch (error) {
            this.logger.error(`Energy accounting failed for node ${node.id}`, error instanceof Error ? error.stack : '')
        }
    }

    private async inTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
        const client = await this.database.pool.connect()
        try {
            await client.query('BEGIN')
            const result = await work(client)
            await client.query('COMMIT')
            return result
        } catch (error) {
            await client
                .query('ROLLBACK')
                .catch((rollbackError: unknown) => this.logger.error('Energy rollback failed', String(rollbackError)))
            throw error
        } finally {
            client.release()
        }
    }
}
