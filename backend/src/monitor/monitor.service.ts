import {
    BadRequestException,
    ConflictException,
    GoneException,
    Injectable,
    NotFoundException,
    UnauthorizedException,
} from '@nestjs/common'
import { randomBytes, randomInt } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { MonitorIdentity, MonitorSample } from '@fullstack-starter/shared'
import { NodeQuota } from './node-quota.js'
import { hashSecret, nodeCredentialHash } from './credential.js'
import { DatabaseService } from '../database/database.service.js'

export type HistoryRange = keyof typeof historyWindows
const historyWindows = {
    '15m': { seconds: 900, resolution: 2 },
    '1h': { seconds: 3600, resolution: 5 },
    '24h': { seconds: 86400, resolution: 120 },
    '7d': { seconds: 604800, resolution: 900 },
    '30d': { seconds: 2592000, resolution: 3600 },
} as const

const tokenFor = (secret: string) => 'ns_' + hashSecret('node credential:' + secret)
const treeColumns =
    'id,name,platform,workload,hostname,arch,os_version AS "osVersion",folder_id AS "folderId",position,last_seen AS "lastSeen"'

@Injectable()
export class MonitorService {
    constructor(
        private readonly database: DatabaseService,
        private readonly nodeQuota: NodeQuota,
    ) {}

    private async transaction<T>(work: (client: PoolClient) => Promise<T>) {
        const client = await this.database.pool.connect()
        try {
            await client.query('BEGIN')
            const result = await work(client)
            await client.query('COMMIT')
            return result
        } catch (error) {
            await client.query('ROLLBACK')
            throw error
        } finally {
            client.release()
        }
    }

    private async editTree<T>(user: string, work: (client: PoolClient) => Promise<T>) {
        return this.transaction(async (client) => {
            await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [user])
            return work(client)
        })
    }

    async start(identity: MonitorIdentity) {
        const secret = randomBytes(32).toString('base64url')
        const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
        for (let i = 0; i < 4; i++) {
            const code = Array.from({ length: 8 }, () => alphabet[randomInt(alphabet.length)]).join('')
            const result = await this.database.pool.query(
                `INSERT INTO monitor_pair(code, secret_hash, token_hash, identity, expires_at)
                 VALUES ($1,$2,$3,$4,now()+interval '10 minutes')
                 ON CONFLICT(code) DO NOTHING RETURNING expires_at AS "expiresAt"`,
                [code, hashSecret(secret), hashSecret(tokenFor(secret)), identity],
            )
            if (result.rowCount) return { code, secret, expiresAt: result.rows[0].expiresAt }
        }
        throw new ConflictException('Try generating another code')
    }

    async approve(user: string, code: string) {
        return this.editTree(user, async (client) => {
            const result = await client.query(
                'SELECT * FROM monitor_pair WHERE code=$1 AND expires_at > now() FOR UPDATE',
                [code],
            )
            const pair = result.rows[0]
            if (!pair) throw new GoneException('Pairing code is invalid or has expired')
            if (pair.node_id) throw new ConflictException('This code has already been approved')
            const { name, platform, workload, hostname, arch, osVersion } = pair.identity as MonitorIdentity
            const {
                rows: [node],
            } = await client.query(
                `INSERT INTO monitor_node(user_id,name,platform,workload,hostname,arch,os_version,token_hash,position)
                 SELECT $1,$2,$3,$4,$5,$6,$7,$8,COALESCE(MAX(position)+1,0)
                 FROM monitor_node WHERE user_id=$1 AND folder_id IS NULL RETURNING id`,
                [user, name, platform, workload, hostname, arch, osVersion, pair.token_hash],
            )
            await client.query('UPDATE monitor_pair SET node_id=$1 WHERE code=$2', [node.id, code])
            return { nodeId: node.id }
        })
    }

    async poll(secret: string) {
        const {
            rows: [pair],
        } = await this.database.pool.query(
            'SELECT node_id FROM monitor_pair WHERE secret_hash=$1 AND expires_at > now()',
            [hashSecret(secret)],
        )
        if (!pair) throw new GoneException('Pairing request expired')
        if (!pair.node_id) return { status: 'pending' }
        // A lost HTTP response can be retried until expiry. Only hashes persist in the database.
        const token = tokenFor(secret)
        this.nodeQuota.remember(hashSecret(token), pair.node_id)
        return { status: 'approved', nodeId: pair.node_id, token }
    }

    async ingest(authorization: string | undefined, sample: MonitorSample) {
        const tokenHash = nodeCredentialHash(authorization)
        if (!tokenHash) throw new UnauthorizedException('Invalid node credential')
        const timestamp = new Date(sample.at)
        const age = Date.now() - timestamp.getTime()
        if (age < -60_000 || age > 86_400_000)
            throw new BadRequestException('Sample timestamp is outside the ingest window')
        const readings = Object.fromEntries(
            sample.metrics.filter((metric) => metric.value !== null).map((metric) => [metric.key, metric.value]),
        )
        return this.transaction(async (client) => {
            const {
                rows: [node],
            } = await client.query('SELECT id FROM monitor_node WHERE token_hash=$1 FOR UPDATE', [tokenHash])
            if (!node) {
                this.nodeQuota.forget(tokenHash)
                throw new UnauthorizedException('Invalid node credential')
            }
            this.nodeQuota.remember(tokenHash, node.id)
            const inserted = await client.query(
                'INSERT INTO monitor_sample(node_id,at,readings) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
                [node.id, timestamp, readings],
            )
            if (inserted.rowCount) {
                await client.query(
                    `UPDATE monitor_node SET last_seen=now(), sample_at=$2, metrics=$3
                     WHERE id=$1 AND (sample_at IS NULL OR sample_at < $2)`,
                    [node.id, timestamp, JSON.stringify(sample.metrics)],
                )
            }
            return { ok: true }
        })
    }

    async tree(user: string) {
        const {
            rows: [tree],
        } = await this.database.pool.query(
            `SELECT
             (SELECT COALESCE(json_agg(n ORDER BY n.position,n.id),'[]') FROM
              (SELECT ${treeColumns} FROM monitor_node WHERE user_id=$1) n) AS nodes,
             (SELECT COALESCE(json_agg(f ORDER BY f.position,f.id),'[]') FROM
              (SELECT id,name,position FROM monitor_folder WHERE user_id=$1) f) AS folders`,
            [user],
        )
        return tree
    }

    async createFolder(user: string, name: string) {
        return this.editTree(user, async (client) => {
            const result = await client.query(
                `INSERT INTO monitor_folder(user_id,name,position)
                 SELECT $1,$2,COALESCE(MAX(position)+1,0) FROM monitor_folder WHERE user_id=$1
                 RETURNING id,name,position`,
                [user, name],
            )
            return result.rows[0]
        })
    }

    private async reorder(
        client: PoolClient,
        ids: string[],
        id: string,
        position: number,
        table: 'monitor_node' | 'monitor_folder',
    ) {
        const ordered = ids.filter((item) => item !== id)
        ordered.splice(Math.min(position, ordered.length), 0, id)
        await client.query(
            `UPDATE ${table} t SET position=(p.ordinality-1)::int
             FROM unnest($1::uuid[]) WITH ORDINALITY p(id,ordinality)
             WHERE t.id=p.id AND t.position <> (p.ordinality-1)::int`,
            [ordered],
        )
    }

    async updateNode(user: string, id: string, patch: { name?: string; folderId?: string | null; position?: number }) {
        return this.editTree(user, async (client) => {
            const {
                rows: [node],
            } = await client.query('SELECT folder_id FROM monitor_node WHERE id=$1 AND user_id=$2', [id, user])
            if (!node) throw new NotFoundException('Node not found')
            const folder = patch.folderId === undefined ? node.folder_id : patch.folderId
            if (folder) {
                const found = await client.query('SELECT id FROM monitor_folder WHERE id=$1 AND user_id=$2', [
                    folder,
                    user,
                ])
                if (!found.rowCount) throw new NotFoundException('Folder not found')
            }
            const moved = node.folder_id !== folder
            await client.query('UPDATE monitor_node SET name=COALESCE($2,name), folder_id=$3 WHERE id=$1', [
                id,
                patch.name,
                folder,
            ])
            if (moved || patch.position !== undefined) {
                const siblings = await client.query(
                    'SELECT id FROM monitor_node WHERE user_id=$1 AND folder_id IS NOT DISTINCT FROM $2::uuid ORDER BY position,id',
                    [user, folder],
                )
                await this.reorder(
                    client,
                    siblings.rows.map((row) => row.id),
                    id,
                    patch.position ?? siblings.rows.length,
                    'monitor_node',
                )
            }
            return { ok: true }
        })
    }

    async updateFolder(user: string, id: string, patch: { name?: string; position?: number }) {
        return this.editTree(user, async (client) => {
            const updated = await client.query(
                'UPDATE monitor_folder SET name=COALESCE($3,name) WHERE id=$1 AND user_id=$2',
                [id, user, patch.name],
            )
            if (!updated.rowCount) throw new NotFoundException('Folder not found')
            if (patch.position !== undefined) {
                const siblings = await client.query(
                    'SELECT id FROM monitor_folder WHERE user_id=$1 ORDER BY position,id',
                    [user],
                )
                await this.reorder(
                    client,
                    siblings.rows.map((row) => row.id),
                    id,
                    patch.position,
                    'monitor_folder',
                )
            }
            return { ok: true }
        })
    }

    async remove(user: string, id: string, table: 'monitor_folder' | 'monitor_node') {
        return this.editTree(user, async (client) => {
            if (table === 'monitor_folder') {
                await client.query(
                    `WITH children AS (
                        SELECT id, row_number() OVER(ORDER BY position,id) AS n FROM monitor_node WHERE folder_id=$1 AND user_id=$2
                     ), root AS (SELECT COALESCE(MAX(position),-1) AS last FROM monitor_node WHERE user_id=$2 AND folder_id IS NULL)
                     UPDATE monitor_node SET folder_id=NULL,position=(root.last+children.n)::int FROM children,root
                     WHERE monitor_node.id=children.id`,
                    [id, user],
                )
            }
            const returning = table === 'monitor_node' ? 'RETURNING token_hash' : ''
            const removed = await client.query(`DELETE FROM ${table} WHERE id=$1 AND user_id=$2 ${returning}`, [
                id,
                user,
            ])
            if (removed.rows[0]?.token_hash) this.nodeQuota.forget(removed.rows[0].token_hash)
            if (!removed.rowCount) throw new NotFoundException('Item not found')
            return { ok: true }
        })
    }

    async live(user: string, id: string) {
        const {
            rows: [node],
        } = await this.database.pool.query(
            'SELECT sample_at AS at,metrics FROM monitor_node WHERE id=$1 AND user_id=$2',
            [id, user],
        )
        if (!node) throw new NotFoundException('Node not found')
        return node
    }

    async history(user: string, id: string, range: HistoryRange, key: string) {
        const { series, resolutionSeconds } = await this.series(user, id, range, [key])
        return { resolutionSeconds, points: series[key] }
    }

    async series(user: string, id: string, range: HistoryRange, keys: string[]) {
        const { seconds, resolution } = historyWindows[range]
        const {
            rows: [node],
        } = await this.database.pool.query('SELECT id FROM monitor_node WHERE id=$1 AND user_id=$2', [id, user])
        if (!node) throw new NotFoundException('Node not found')
        const { rows } = await this.database.pool.query(
            `WITH readings AS (
                SELECT at, key, v AS total, 1 AS samples, v AS low, v AS high FROM monitor_sample
                CROSS JOIN unnest($2::text[]) AS keys(key)
                CROSS JOIN LATERAL (SELECT (readings->>key)::float8 AS v OFFSET 0) r
                WHERE node_id=$1 AND at >= now()-make_interval(secs=>$3) AND r.v IS NOT NULL
                UNION ALL
                SELECT at, key,(s->>0)::float8,(s->>1)::int,(s->>2)::float8,(s->>3)::float8 FROM monitor_minute
                CROSS JOIN unnest($2::text[]) AS keys(key)
                CROSS JOIN LATERAL (SELECT statistics->key AS s OFFSET 0) r
                WHERE node_id=$1 AND at >= now()-make_interval(secs=>$3) AND r.s IS NOT NULL
             )
             SELECT date_bin(make_interval(secs=>$4),at,timestamptz '2000-01-01') AS at, key,
                SUM(total)/SUM(samples) AS value, MIN(low) AS min, MAX(high) AS max
             FROM readings GROUP BY 1,2 ORDER BY 1`,
            [id, keys, seconds, resolution],
        )
        type Point = { at: Date; value: number; min: number; max: number }
        const series: Record<string, Point[]> = Object.fromEntries(keys.map((key) => [key, []]))
        for (const { key, at, value, min, max } of rows) series[key].push({ at, value, min, max })
        return { resolutionSeconds: resolution, series }
    }
}
