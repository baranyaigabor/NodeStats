import { ConflictException, Injectable, NotFoundException } from '@nestjs/common'
import {
    MEMORY_PROCESS_WATCH_LIMIT,
    MEMORY_SUSPECT_LIMIT,
    MEMORY_TREND_POINT_LIMIT,
    type MemoryGrowthSuspect,
    type MemoryGrowthSuspects,
    type ProcessWatch,
    type ProcessWatchInput,
} from '@fullstack-starter/shared'
import { DatabaseService } from '../../database/database.service.js'
import { AnomalyRulesService } from './anomaly-rules.service.js'
import { MemoryAnalysis, type SubjectAssessment } from './memory-analysis.js'
import type { MemoryPoint } from './memory-fit.js'

type NodeRow = { id: string; name: string }
type WatchRow = { id: string; node_id: string; process_name: string; created_at: Date }

/** Most nodes of one account a suspects request evaluates. */
export const MAX_NODES_PER_REQUEST = 512

function downsample(points: readonly MemoryPoint[], limit: number): MemoryPoint[] {
    if (points.length <= limit) return [...points]
    const last = points.length - 1
    return Array.from({ length: limit }, (_, index) => points[Math.round((index * last) / (limit - 1))])
}

function toSuspect(node: NodeRow, entry: SubjectAssessment): MemoryGrowthSuspect | null {
    if (entry.assessment.status !== 'growing') return null
    const { fit } = entry.assessment
    return {
        nodeId: node.id,
        nodeName: node.name,
        subject: entry.subject,
        fit: {
            growthBytesPerHour: fit.growthBytesPerHour,
            windowSeconds: Math.round(fit.windowMs / 1000),
            rSquared: fit.rSquared,
            samples: fit.samples,
            coverage: fit.coverage,
            latestBytes: fit.latestBytes,
            from: new Date(fit.fromMs).toISOString(),
            to: new Date(fit.toMs).toISOString(),
        },
        trend: downsample(
            entry.points.filter(({ at }) => at >= fit.fromMs),
            MEMORY_TREND_POINT_LIMIT,
        ).map(({ at, bytes }) => ({ at: new Date(at).toISOString(), bytes })),
    }
}

function toWatch(row: WatchRow): ProcessWatch {
    return {
        id: row.id,
        nodeId: row.node_id,
        processName: row.process_name,
        createdAt: row.created_at.toISOString(),
    }
}

/** Account API of the memory anomaly detection: current suspects and the explicitly watched processes. */
@Injectable()
export class AnomalyService {
    constructor(
        private readonly database: DatabaseService,
        private readonly rules: AnomalyRulesService,
        private readonly analysis: MemoryAnalysis,
    ) {}

    /**
     * Lists the series that currently show sustained memory growth, fastest first.
     * @param userId Owner account.
     * @param nodeId Limit the answer to one node of the account.
     * @param now Epoch milliseconds, injectable for tests.
     * @throws NotFoundException when the node does not belong to the account.
     */
    async suspects(userId: string, nodeId?: string, now: number = Date.now()): Promise<MemoryGrowthSuspects> {
        const config = await this.rules.get(userId)
        const nodes = await this.nodes(userId, nodeId)
        const suspects: MemoryGrowthSuspect[] = []
        for (const node of nodes)
            for (const entry of await this.analysis.assessNode(node.id, config, now)) {
                const suspect = toSuspect(node, entry)
                if (suspect) suspects.push(suspect)
            }
        suspects.sort((a, b) => b.fit.growthBytesPerHour - a.fit.growthBytesPerHour)
        return { suspects: suspects.slice(0, MEMORY_SUSPECT_LIMIT), config, now: new Date(now).toISOString() }
    }

    private async nodes(userId: string, nodeId?: string): Promise<NodeRow[]> {
        const { rows } = await this.database.pool.query<NodeRow>(
            `SELECT id, name FROM monitor_node WHERE user_id=$1 AND ($2::uuid IS NULL OR id=$2::uuid)
             ORDER BY id LIMIT $3`,
            [userId, nodeId ?? null, MAX_NODES_PER_REQUEST],
        )
        if (nodeId && !rows.length) throw new NotFoundException('Node not found')
        return rows
    }

    /**
     * Lists the processes an account watches.
     * @param userId Owner account.
     */
    async watches(userId: string): Promise<{ watches: ProcessWatch[] }> {
        const { rows } = await this.database.pool.query<WatchRow>(
            `SELECT id, node_id, process_name, created_at FROM monitor_anomaly_watch
             WHERE user_id=$1 ORDER BY created_at, id LIMIT $2`,
            [userId, MEMORY_PROCESS_WATCH_LIMIT],
        )
        return { watches: rows.map(toWatch) }
    }

    /**
     * Starts watching a process by name. Watching the same name on a node again returns the existing watch.
     * @param userId Owner account.
     * @param input Node and process name.
     * @throws NotFoundException when the node does not belong to the account.
     * @throws ConflictException when the account already watches the maximum number of processes.
     */
    async watch(userId: string, input: ProcessWatchInput): Promise<ProcessWatch> {
        const client = await this.database.pool.connect()
        try {
            await client.query('BEGIN')
            await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['anomaly-watch:' + userId])
            const node = await client.query('SELECT 1 FROM monitor_node WHERE id=$1 AND user_id=$2', [
                input.nodeId,
                userId,
            ])
            if (!node.rowCount) throw new NotFoundException('Node not found')
            const watch = await this.insertWatch(client, userId, input)
            await client.query('COMMIT')
            return watch
        } catch (error) {
            await client.query('ROLLBACK')
            throw error
        } finally {
            client.release()
        }
    }

    private async insertWatch(
        client: { query: DatabaseService['pool']['query'] },
        userId: string,
        input: ProcessWatchInput,
    ): Promise<ProcessWatch> {
        const existing = await client.query<WatchRow>(
            'SELECT id, node_id, process_name, created_at FROM monitor_anomaly_watch WHERE node_id=$1 AND process_name=$2',
            [input.nodeId, input.processName],
        )
        if (existing.rows[0]) return toWatch(existing.rows[0])
        const total = await client.query<{ count: string }>(
            'SELECT count(*) FROM monitor_anomaly_watch WHERE user_id=$1',
            [userId],
        )
        if (Number(total.rows[0].count) >= MEMORY_PROCESS_WATCH_LIMIT)
            throw new ConflictException('This account already watches the maximum number of processes.')
        const inserted = await client.query<WatchRow>(
            `INSERT INTO monitor_anomaly_watch (user_id, node_id, process_name) VALUES ($1,$2,$3)
             RETURNING id, node_id, process_name, created_at`,
            [userId, input.nodeId, input.processName],
        )
        return toWatch(inserted.rows[0])
    }

    /**
     * Stops watching a process.
     * @param userId Owner account.
     * @param id Watch id.
     * @throws NotFoundException when the watch does not belong to the account.
     */
    async unwatch(userId: string, id: string): Promise<{ ok: true }> {
        const result = await this.database.pool.query('DELETE FROM monitor_anomaly_watch WHERE id=$1 AND user_id=$2', [
            id,
            userId,
        ])
        if (!result.rowCount) throw new NotFoundException('Watch not found')
        return { ok: true }
    }
}
