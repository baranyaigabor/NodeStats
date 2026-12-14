import { Injectable } from '@nestjs/common'
import type { MemorySubject } from '@fullstack-starter/shared'
import type { PoolClient } from 'pg'
import { DatabaseService } from '../../database/database.service.js'
import type { MemoryPoint } from './memory-fit.js'
import { bucketStart, type MemoryHistoryPolicy } from './memory-history-policy.js'
import type { MemoryReading } from './memory-readings.js'
import { MEMORY_SUBJECT_STALE_SECONDS, planSubjectAdmission, type StoredSubject } from './memory-subject-admission.js'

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

type StoredRow = {
    subject: string
    kind: MemorySubject['kind']
    updated_at: Date
    stale: boolean
    usage: number
    growth: number
}

/** All stored points of one series together with the subject they belong to. */
export type MemorySeries = { subject: MemorySubject; points: MemoryPoint[] }

const LOAD_SERIES_SQL = `SELECT s.subject, s.kind, s.name, p.bucket_at, p.epoch, p.bytes, p.limit_bytes, p.replicas
    FROM monitor_memory_subject s
    LEFT JOIN monitor_memory_point p
        ON p.node_id = s.node_id AND p.subject = s.subject AND p.bucket_at >= $2 AND p.bucket_at <= $3
    WHERE s.node_id=$1
    ORDER BY s.subject, p.bucket_at LIMIT $4`

const STORED_SUBJECTS_SQL = `SELECT s.subject, s.kind, s.updated_at,
        s.updated_at < now() - make_interval(secs => $2) AS stale,
        COALESCE(latest.bytes, 0) AS usage, GREATEST(COALESCE(latest.bytes - first.bytes, 0), 0) AS growth
    FROM monitor_memory_subject s
    LEFT JOIN LATERAL (
        SELECT p.bytes FROM monitor_memory_point p
        WHERE p.node_id = s.node_id AND p.subject = s.subject ORDER BY p.bucket_at DESC LIMIT 1
    ) latest ON true
    LEFT JOIN LATERAL (
        SELECT p.bytes FROM monitor_memory_point p
        WHERE p.node_id = s.node_id AND p.subject = s.subject ORDER BY p.bucket_at ASC LIMIT 1
    ) first ON true
    WHERE s.node_id = $1`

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
     * Stores the readings of one sample slot. A node that is full gives room to a new series by dropping the series
     * it has not recorded for the longest time (over an hour), otherwise the one that uses the least memory when the
     * newcomer uses more; a newcomer that outranks nothing is dropped. Workers that record the same node take turns.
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
        const client = await this.database.pool.connect()
        try {
            await client.query('BEGIN')
            await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['memory-subjects:' + nodeId])
            const accepted = await this.admit(client, nodeId, readings, policy.maxSubjectsPerNode)
            if (accepted.length) {
                await client.query(RECORD_SQL, [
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
            await client.query('COMMIT')
        } catch (error) {
            await client.query('ROLLBACK').catch(() => undefined)
            throw error
        } finally {
            client.release()
        }
    }

    private async admit(
        client: PoolClient,
        nodeId: string,
        readings: readonly MemoryReading[],
        cap: number,
    ): Promise<readonly MemoryReading[]> {
        const { rows } = await client.query<StoredRow>(STORED_SUBJECTS_SQL, [nodeId, MEMORY_SUBJECT_STALE_SECONDS])
        const stored: StoredSubject[] = rows.map((row) => ({
            id: row.subject,
            kind: row.kind,
            updatedAt: row.updated_at.getTime(),
            stale: row.stale,
            usage: row.usage,
            growth: row.growth,
        }))
        const plan = planSubjectAdmission({
            stored,
            incoming: readings.map(({ subject, bytes }) => ({ id: subject.id, kind: subject.kind, usage: bytes })),
            cap,
        })
        if (plan.evicted.length) {
            await client.query('DELETE FROM monitor_memory_subject WHERE node_id=$1 AND subject = ANY($2::text[])', [
                nodeId,
                plan.evicted,
            ])
        }
        const evicted = new Set(plan.evicted)
        const kept = new Set([...stored.map(({ id }) => id).filter((id) => !evicted.has(id)), ...plan.admitted])
        return readings.filter(({ subject }) => kept.has(subject.id))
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
