import { Injectable } from '@nestjs/common'
import type { MemorySubject } from '@fullstack-starter/shared'
import { DatabaseService } from '../../database/database.service.js'
import type { MemoryPoint } from './memory-fit.js'
import { bucketStart, type MemoryHistoryPolicy } from './memory-history-policy.js'
import type { MemoryReading } from './memory-readings.js'

type PointRow = {
    subject: string
    kind: MemorySubject['kind']
    name: string
    bucket_at: Date | null
    epoch: string | null
    bytes: number | null
    limit_bytes: number | null
    replicas: number | null
}

/** All stored points of one series together with the subject they belong to. */
export type MemorySeries = { subject: MemorySubject; points: MemoryPoint[] }

const LOAD_SERIES_SQL = `SELECT s.subject, s.kind, s.name, p.bucket_at, p.epoch, p.bytes, p.limit_bytes, p.replicas
    FROM monitor_memory_subject s
    LEFT JOIN monitor_memory_point p
        ON p.node_id = s.node_id AND p.subject = s.subject AND p.bucket_at >= $2 AND p.bucket_at <= $3
    WHERE s.node_id=$1
    ORDER BY s.subject, p.bucket_at LIMIT $4`

const RECORD_SQL = `WITH incoming AS (
        SELECT * FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::float8[], $7::float8[], $8::int[])
        AS t(subject, kind, name, epoch, bytes, limit_bytes, replicas)
    ), subjects AS (
        INSERT INTO monitor_memory_subject (node_id, subject, kind, name, updated_at)
        SELECT $1::uuid, subject, kind, name, now() FROM incoming
        ON CONFLICT (node_id, subject) DO UPDATE SET kind = EXCLUDED.kind, name = EXCLUDED.name, updated_at = now()
        RETURNING subject
    )
    INSERT INTO monitor_memory_point (node_id, subject, bucket_at, epoch, bytes, limit_bytes, replicas)
    SELECT $1::uuid, i.subject, $9::timestamptz, i.epoch, i.bytes, i.limit_bytes, i.replicas
    FROM incoming i JOIN subjects s ON s.subject = i.subject
    ON CONFLICT DO NOTHING`

/**
 * Bounded memory history of workloads and watched processes. A point is kept per sample slot, so writing the same slot
 * again is a no-op and any number of workers can record the same sample.
 */
@Injectable()
export class MemorySeriesStore {
    constructor(private readonly database: DatabaseService) {}

    /**
     * Stores the readings of one sample slot. New series beyond the per node cap are dropped.
     * @param nodeId Node the readings belong to.
     * @param at Time of the sample.
     * @param readings Known readings of the sample.
     * @param policy Storage limits.
     */
    async record(
        nodeId: string,
        at: number,
        readings: readonly MemoryReading[],
        policy: MemoryHistoryPolicy,
    ): Promise<void> {
        if (!readings.length) return
        const accepted = await this.withinCap(nodeId, readings, policy.maxSubjectsPerNode)
        if (!accepted.length) return
        await this.database.pool.query(RECORD_SQL, [
            nodeId,
            accepted.map(({ subject }) => subject.id),
            accepted.map(({ subject }) => subject.kind),
            accepted.map(({ subject }) => subject.name),
            accepted.map(({ epoch }) => epoch),
            accepted.map(({ bytes }) => bytes),
            accepted.map(({ limitBytes }) => limitBytes),
            accepted.map(({ replicas }) => replicas),
            new Date(bucketStart(at, policy)),
        ])
    }

    private async withinCap(
        nodeId: string,
        readings: readonly MemoryReading[],
        cap: number,
    ): Promise<readonly MemoryReading[]> {
        const { rows } = await this.database.pool.query<{ subject: string }>(
            'SELECT subject FROM monitor_memory_subject WHERE node_id=$1',
            [nodeId],
        )
        const known = new Set(rows.map(({ subject }) => subject))
        let room = Math.max(0, cap - known.size)
        return readings.filter(({ subject }) => known.has(subject.id) || room-- > 0)
    }

    /**
     * Loads every series of a node with the points inside a time range. A series without points in the range is
     * still returned, so a node that went silent is judged by its no-data policy and not forgotten.
     * @param nodeId Node to read.
     * @param from Start of the range, epoch milliseconds.
     * @param to End of the range, epoch milliseconds.
     * @param policy Storage limits that bound the rows read.
     */
    async loadNode(nodeId: string, from: number, to: number, policy: MemoryHistoryPolicy): Promise<MemorySeries[]> {
        const rowLimit = policy.maxSubjectsPerNode * policy.maxPointsPerSubject
        const { rows } = await this.database.pool.query<PointRow>(LOAD_SERIES_SQL, [
            nodeId,
            new Date(from),
            new Date(to),
            rowLimit,
        ])
        const series = new Map<string, MemorySeries>()
        for (const row of rows) {
            const entry = series.get(row.subject) ?? {
                subject: { kind: row.kind, id: row.subject, name: row.name },
                points: [],
            }
            if (row.bucket_at && row.bytes !== null)
                entry.points.push({
                    at: row.bucket_at.getTime(),
                    bytes: row.bytes,
                    epoch: row.epoch ?? '',
                    limitBytes: row.limit_bytes,
                    replicas: row.replicas,
                })
            series.set(row.subject, entry)
        }
        return [...series.values()]
    }

    /**
     * Lists the process names an account watches on a node.
     * @param nodeId Node to read.
     */
    async watchedProcesses(nodeId: string): Promise<ReadonlySet<string>> {
        const { rows } = await this.database.pool.query<{ process_name: string }>(
            'SELECT process_name FROM monitor_anomaly_watch WHERE node_id=$1',
            [nodeId],
        )
        return new Set(rows.map(({ process_name }) => process_name))
    }
}
