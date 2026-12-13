import {
    BadRequestException,
    ConflictException,
    GoneException,
    Injectable,
    NotFoundException,
    Optional,
    UnauthorizedException,
} from '@nestjs/common'
import { randomBytes, randomInt, randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import {
    MonitorTaskPlatformSchema,
    MonitorWorkloadLevelSchema,
    deduplicateMonitorNodes,
    monitorRangeSeconds,
    monitorRangeLimit,
    monitorWorkloadMarker,
    monitorWorkloadControl,
    monitorWorkloadStorage,
    sameMonitorHost,
    type MonitorHistoryRange,
    type MonitorIdentity,
    type MonitorSample,
    type MonitorTasks,
    type MonitorTaskTarget,
    type WorkloadActionInput,
    type WorkloadActions,
} from '@fullstack-starter/shared'
import { NodeQuota } from './node-quota.js'
import { hashSecret, nodeCredentialHash } from './credential.js'
import {
    eligibleWorkload,
    exchangeWorkloadAction,
    workloadJobStatus,
    type WorkloadControl,
} from './workload-actions.js'
import { WorkloadLogCache } from './workload-log-cache.js'
import { DatabaseService } from '../database/database.service.js'

const presetResolution: Record<number, number> = { 900: 2, 3600: 10, 86400: 120, 604800: 600, 2592000: 1800 }
const historyResolutions = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600]

const tokenFor = (secret: string) => 'ns_' + hashSecret('node credential:' + secret)
const treeColumns =
    'id,name,platform,workload,hostname,arch,os_version AS "osVersion",folder_id AS "folderId",position,refresh_interval_ms AS "refreshIntervalMs",last_seen AS "lastSeen"'

type TaskJob = NonNullable<MonitorTasks['job']> & { started: string; deadline: number }
type TaskState = { at: number; processes: MonitorTasks['processes']; job?: TaskJob; control?: WorkloadControl }

const tasksSupported = (node: { platform: string; workload: string | null }) =>
    !node.workload && MonitorTaskPlatformSchema.safeParse(node.platform).success
const taskFreshnessMs = (refreshIntervalMs?: number | null) =>
    Math.max(12_000, (refreshIntervalMs ?? 2_000) * 2 + 6_000)

function currentJob(job: TaskJob | undefined, now: number): TaskJob | undefined {
    if (!job || now <= job.deadline) return job
    if (job.status === 'queued') return { ...job, status: 'expired' }
    if (job.status === 'sent') return { ...job, status: 'unknown' }
    return job
}

@Injectable()
export class MonitorService {
    private readonly lastHistoryWrite = new Map<string, number>()
    constructor(
        private readonly database: DatabaseService,
        private readonly nodeQuota: NodeQuota,
        @Optional() private readonly workloadLogs?: WorkloadLogCache,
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
            if (!workload) {
                const existing = await client.query<{
                    id: string
                    platform: string
                    workload: string | null
                    hostname: string | null
                    arch: string | null
                    tokenHash: string
                }>(
                    `SELECT id,platform,workload,hostname,arch,token_hash AS "tokenHash"
                     FROM monitor_node
                     WHERE user_id=$1 AND workload IS NULL
                     ORDER BY last_seen DESC NULLS LAST, position ASC, id ASC
                     FOR UPDATE`,
                    [user],
                )
                const matches = existing.rows.filter((row) =>
                    sameMonitorHost(row, { platform, workload, hostname, arch }),
                )
                if (matches.length > 0) {
                    const [keeper, ...duplicates] = matches
                    await client.query(
                        `UPDATE monitor_node
                         SET token_hash=$2,
                             platform=$3,
                             hostname=COALESCE($4,hostname),
                             arch=COALESCE($5,arch),
                             os_version=COALESCE($6,os_version)
                         WHERE id=$1`,
                        [keeper.id, pair.token_hash, platform, hostname ?? null, arch ?? null, osVersion ?? null],
                    )
                    this.nodeQuota.forget(keeper.tokenHash)
                    for (const dup of duplicates) {
                        await client.query(
                            `INSERT INTO monitor_sample(node_id,at,readings)
                             SELECT $1,at,readings FROM monitor_sample WHERE node_id=$2
                             ON CONFLICT DO NOTHING`,
                            [keeper.id, dup.id],
                        )
                        await client.query(
                            `INSERT INTO monitor_minute(node_id,at,statistics)
                             SELECT $1,at,statistics FROM monitor_minute WHERE node_id=$2
                             ON CONFLICT DO NOTHING`,
                            [keeper.id, dup.id],
                        )
                        await client.query('DELETE FROM monitor_node WHERE id=$1 AND user_id=$2', [dup.id, user])
                        this.nodeQuota.forget(dup.tokenHash)
                    }
                    await client.query('UPDATE monitor_pair SET node_id=$1 WHERE code=$2', [keeper.id, code])
                    return { nodeId: keeper.id }
                }
            }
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
        return this.transaction(async (client) => {
            const {
                rows: [node],
            } = await client.query(
                'SELECT id,platform,workload,task_state,sample_at,refresh_interval_ms FROM monitor_node WHERE token_hash=$1 FOR UPDATE',
                [tokenHash],
            )
            if (!node) {
                this.nodeQuota.forget(tokenHash)
                throw new UnauthorizedException('Invalid node credential')
            }
            this.nodeQuota.remember(tokenHash, node.id, node.refresh_interval_ms ?? null)
            const refreshMeta = node.refresh_interval_ms != null ? { refreshIntervalMs: node.refresh_interval_ms } : {}
            const sampleTime = timestamp.getTime()
            if (node.sample_at && sampleTime === new Date(node.sample_at).getTime()) {
                return { ok: true, ...refreshMeta }
            }
            const includeWorkloads =
                !node.sample_at ||
                Math.floor(sampleTime / 10_000) > Math.floor(new Date(node.sample_at).getTime() / 10_000)
            const readings = Object.fromEntries(
                sample.metrics
                    .filter(
                        ({ key, value, scope }) =>
                            value !== null &&
                            (!key.startsWith('workload.') ||
                                (includeWorkloads &&
                                    (/[.](allocated|host)$/.test(key) ||
                                        (key.endsWith('.used') && monitorWorkloadStorage.test(key)) ||
                                        (/[.](cpu|memory)[.]used$/.test(key) &&
                                            (scope === 'Kubernetes deployment' ||
                                                MonitorWorkloadLevelSchema.safeParse(scope).success))))),
                    )
                    .map(({ key, value }) => [key, value]),
            )
            if (node.refresh_interval_ms != null && node.refresh_interval_ms < 1000) {
                const prevWrite = this.lastHistoryWrite.get(node.id) ?? 0
                if (prevWrite === 0 || sampleTime - prevWrite >= 1000) {
                    const inserted = await client.query(
                        'INSERT INTO monitor_sample(node_id,at,readings) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
                        [node.id, timestamp, readings],
                    )
                    if (!inserted.rowCount) return { ok: true, ...refreshMeta }
                    this.lastHistoryWrite.set(node.id, sampleTime)
                }
            } else {
                const inserted = await client.query(
                    'INSERT INTO monitor_sample(node_id,at,readings) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
                    [node.id, timestamp, readings],
                )
                if (!inserted.rowCount) return { ok: true, ...refreshMeta }
            }

            const now = Date.now()
            const ingestAgeWindow = Math.max(15_000, (node.refresh_interval_ms ?? 2_000) * 2 + 6_000)
            const report = Math.abs(age) < ingestAgeWindow && tasksSupported(node) ? sample.tasks : undefined
            const prior = node.task_state as TaskState | null
            let job = currentJob(prior?.job, now)
            let task
            if (report) {
                if (job && report.result?.id === job.id && (job.status === 'sent' || job.status === 'unknown')) {
                    job.status = report.result.status
                } else if (job?.status === 'queued') {
                    const { id, pid, started } = job
                    if (
                        report.processes.some(
                            (process) => process.pid === pid && process.started === started && process.canQuit,
                        )
                    ) {
                        task = { id, pid, started }
                        job = { ...job, status: 'sent', deadline: now + ingestAgeWindow }
                    } else {
                        job.status = 'unavailable'
                    }
                }
            } else if (job?.status === 'queued') {
                job.status = 'expired'
            }

            const exchange = exchangeWorkloadAction(
                prior?.control,
                Math.abs(age) < ingestAgeWindow && tasksSupported(node) ? sample.workloadControl : undefined,
                sample.metrics,
                now,
            )
            const state: TaskState | null =
                report || job || exchange.state
                    ? { at: report ? now : 0, processes: report?.processes ?? [], job, control: exchange.state }
                    : null
            const saved = await client.query(
                `UPDATE monitor_node SET last_seen=now(), sample_at=$2, metrics=$3, task_state=$4
                 WHERE id=$1 AND (sample_at IS NULL OR sample_at < $2)`,
                [node.id, timestamp, JSON.stringify(sample.metrics), state],
            )
            if (saved.rowCount && exchange.excerpt) {
                await this.workloadLogs?.put(exchange.excerpt.id, exchange.excerpt.logs).catch(() => undefined)
            }
            return saved.rowCount
                ? {
                      ok: true,
                      ...refreshMeta,
                      ...(task ? { task } : {}),
                      ...(exchange.command ? { workloadCommand: exchange.command } : {}),
                  }
                : { ok: true, ...refreshMeta }
        })
    }

    async tree(user: string, includeSummary = false) {
        const columns = includeSummary
            ? `${treeColumns},sample_at AS "sampleAt",jsonb_build_object(
                 'cpu',jsonb_path_query_first(metrics,'$[*] ? (@.key == "cpu.usage" && @.unit == "%").value'),
                 'gpu',COALESCE(
                     jsonb_path_query_first(metrics,'$[*] ? (@.key == "gpu.usage" && @.unit == "%" && @.value.type() == "number").value'),
                     jsonb_path_query_first(metrics,'$[*] ? (@.group == "gpu" && @.key like_regex "[.]usage$" && @.unit == "%" && @.value.type() == "number").value'),
                     jsonb_path_query_first(metrics,'$[*] ? (@.group == "gpu" && @.unit == "%" && @.value.type() == "number").value')
                 ),
                 'memory',jsonb_path_query_first(metrics,'$[*] ? (@.key == "memory.usage" && @.unit == "%").value')
              ) AS utilization, jsonb_build_object(
                 'power', COALESCE(
                     jsonb_path_query_first(metrics,'$[*] ? (@.key == "power.system.load" && @.unit == "W" && @.value.type() == "number")'),
                     jsonb_path_query_first(metrics,'$[*] ? (@.group == "power" && @.unit == "W" && @.value.type() == "number")')
                 ) - ARRAY['key','group','label','scope','reason'],
                 'temperature', jsonb_path_query_first(metrics,'$[*] ? (@.group == "temperature" && @.unit == "°C" && @.value.type() == "number")') - ARRAY['key','group','label','scope','reason'],
                 'storage', jsonb_path_query_first(metrics,'$[*] ? (@.group == "storage" && @.key like_regex "[.]usage$" && @.unit == "%" && @.value.type() == "number")') - ARRAY['key','group','label','scope','reason'],
                 'network', jsonb_path_query_first(metrics,'$[*] ? (@.group == "network" && @.unit == "B/s" && @.key like_regex "[.]rx$" && @.value.type() == "number")') - ARRAY['key','group','label','scope','reason'],
                 'upload', jsonb_path_query_first(metrics,'$[*] ? (@.key == "network.upload" && @.unit == "B/s" && @.value.type() == "number")') - ARRAY['key','group','label','scope','reason'],
                 'download', jsonb_path_query_first(metrics,'$[*] ? (@.key == "network.download" && @.unit == "B/s" && @.value.type() == "number")') - ARRAY['key','group','label','scope','reason'],
                 'system', jsonb_path_query_first(metrics,'$[*] ? (@.key == "system.uptime" && @.unit == "s" && @.value.type() == "number")') - ARRAY['key','group','label','scope','reason']
              ) AS readings`
            : treeColumns
        const inventory = `(WITH storage AS (
            SELECT coalesce(jsonb_object_agg(reading->>'key', reading->'value'), '{}'::jsonb) AS by_key
            FROM jsonb_array_elements(metrics) reading
            WHERE reading->>'key' ~ $4 AND reading->>'unit' = 'B'
              AND CASE WHEN jsonb_typeof(reading->'value') = 'number'
                       THEN (reading->>'value')::numeric >= 0 END
        ), controls AS (
            SELECT coalesce(jsonb_object_agg(reading->>'key', true), '{}'::jsonb) AS by_key
            FROM jsonb_array_elements(metrics) reading
            WHERE reading->>'key' ~ $5 AND reading->'value' = '1'::jsonb
        )
        SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
            'id', target.prefix,
            'kind', split_part(item->>'key', '.', 2),
            'name', item->>'label',
            'running', coalesce(item->'value' = '1'::jsonb, false),
            'stateKnown', CASE WHEN item->'value' IN ('0'::jsonb, '1'::jsonb) THEN true ELSE false END,
            'level', CASE WHEN item->>'scope' = ANY($3::text[]) THEN item->>'scope' END,
            'deployment', CASE WHEN item->>'scope' = 'Kubernetes deployment' THEN true END,
            'control', controls.by_key->(target.prefix || '.control'),
            'composeProject', CASE WHEN split_part(item->>'key', '.', 2) = 'docker' THEN item->>'composeProject' END,
            'composeService', CASE WHEN split_part(item->>'key', '.', 2) = 'docker' THEN item->>'composeService' END,
            'storageUsedBytes', storage.by_key->(target.prefix || '.storage.used'),
            'storageCapacityBytes', NULLIF(storage.by_key->(target.prefix || '.storage.capacity'), '0'::jsonb)
        )) ORDER BY item->>'label'), '[]'::jsonb)
        FROM jsonb_array_elements(metrics) item CROSS JOIN storage CROSS JOIN controls
        CROSS JOIN LATERAL (SELECT regexp_replace(item->>'key', '[.]present$', '') AS prefix) target
        WHERE item->>'key' ~ $2) AS workloads`
        const {
            rows: [tree],
        } = await this.database.pool.query(
            `SELECT
             (SELECT COALESCE(json_agg(n ORDER BY n.position,n.id),'[]') FROM
              (SELECT ${columns},${inventory} FROM monitor_node WHERE user_id=$1) n) AS nodes,
             (SELECT COALESCE(json_agg(f ORDER BY f.position,f.id),'[]') FROM
              (SELECT id,name,position FROM monitor_folder WHERE user_id=$1) f) AS folders`,
            [
                user,
                monitorWorkloadMarker.source,
                MonitorWorkloadLevelSchema.options,
                monitorWorkloadStorage.source,
                monitorWorkloadControl.source,
            ],
        )
        return {
            ...tree,
            nodes: deduplicateMonitorNodes(tree.nodes),
        }
    }

    async tasks(user: string, id: string): Promise<MonitorTasks> {
        const {
            rows: [node],
        } = await this.database.pool.query(
            'SELECT platform,workload,task_state,refresh_interval_ms FROM monitor_node WHERE id=$1 AND user_id=$2',
            [id, user],
        )
        if (!node || !tasksSupported(node)) throw new NotFoundException('Task Manager is unavailable for this node')
        const now = Date.now()
        const state = node.task_state as TaskState | null
        const available = Boolean(state && now - state.at < taskFreshnessMs(node.refresh_interval_ms))
        const job = currentJob(state?.job, now)
        return {
            available,
            processes: available ? state!.processes : [],
            job: job ? { id: job.id, name: job.name, pid: job.pid, status: job.status } : null,
            ...(node.refresh_interval_ms != null ? { refreshIntervalMs: node.refresh_interval_ms } : {}),
        }
    }

    async forceQuit(user: string, id: string, target: MonitorTaskTarget) {
        return this.transaction(async (client) => {
            const {
                rows: [node],
            } = await client.query(
                'SELECT platform,workload,task_state,refresh_interval_ms FROM monitor_node WHERE id=$1 AND user_id=$2 FOR UPDATE',
                [id, user],
            )
            if (!node || !tasksSupported(node)) throw new NotFoundException('Task Manager is unavailable for this node')
            const now = Date.now()
            const state = node.task_state as TaskState | null
            if (!state || now - state.at >= taskFreshnessMs(node.refresh_interval_ms))
                throw new ConflictException('Task Manager is offline or disabled')
            const active = currentJob(state.job, now)
            if (active?.status === 'queued' || active?.status === 'sent')
                throw new ConflictException('A force quit is already in progress')
            const process = state.processes.find(
                (item) => item.pid === target.pid && item.started === target.started && item.canQuit,
            )
            if (!process) throw new ConflictException('This process is no longer available to force quit')
            const deadline = now + Math.max(10_000, (node.refresh_interval_ms ?? 2_000) * 2 + 6_000)
            state.job = { ...target, name: process.name, id: randomUUID(), status: 'queued', deadline }
            await client.query('UPDATE monitor_node SET task_state=$2 WHERE id=$1', [id, state])
            return { ok: true }
        })
    }

    async workloadActions(user: string, id: string, target: string): Promise<WorkloadActions> {
        const {
            rows: [node],
        } = await this.database.pool.query(
            'SELECT platform,workload,task_state,metrics,refresh_interval_ms FROM monitor_node WHERE id=$1 AND user_id=$2',
            [id, user],
        )
        if (!node || !tasksSupported(node)) throw new NotFoundException('Workload host not found')
        const control = (node.task_state as TaskState | null)?.control
        const now = Date.now()
        const job = workloadJobStatus(control?.job, now)
        const visible = job?.target === target ? job : undefined
        const logs =
            visible?.operation === 'logs' && visible.status === 'done' && visible.deadline >= now
                ? await this.workloadLogs?.get(visible.id).catch(() => undefined)
                : undefined
        return {
            available: Boolean(
                control &&
                now - control.at < taskFreshnessMs(node.refresh_interval_ms) &&
                (eligibleWorkload(node.metrics, { target, operation: 'logs' }) ||
                    eligibleWorkload(node.metrics, { target, operation: 'start' })),
            ),
            job: visible
                ? { id: visible.id, operation: visible.operation, target, status: visible.status, logs }
                : null,
        }
    }

    async requestWorkloadAction(user: string, id: string, input: WorkloadActionInput) {
        return this.transaction(async (client) => {
            const {
                rows: [node],
            } = await client.query(
                'SELECT platform,workload,task_state,metrics,refresh_interval_ms FROM monitor_node WHERE id=$1 AND user_id=$2 FOR UPDATE',
                [id, user],
            )
            if (!node || !tasksSupported(node)) throw new NotFoundException('Workload host not found')
            const state = node.task_state as TaskState | null
            const now = Date.now()
            if (!state?.control || now - state.control.at >= taskFreshnessMs(node.refresh_interval_ms))
                throw new ConflictException('Workload controls are disabled or the host is offline')
            const active = workloadJobStatus(state.control.job, now)
            if (active?.status === 'queued' || active?.status === 'sent')
                throw new ConflictException('Another workload action is in progress on this host')
            if (!eligibleWorkload(node.metrics, input))
                throw new ConflictException('This workload action is unavailable')
            const deadline = now + Math.max(10_000, (node.refresh_interval_ms ?? 2_000) * 2 + 6_000)
            state.control.job = { ...input, id: randomUUID(), status: 'queued', deadline }
            await client.query('UPDATE monitor_node SET task_state=$2 WHERE id=$1', [id, state])
            return { ok: true }
        })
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

    async updateNode(
        user: string,
        id: string,
        patch: { name?: string; folderId?: string | null; position?: number; refreshIntervalMs?: number | null },
    ) {
        return this.editTree(user, async (client) => {
            const {
                rows: [node],
            } = await client.query(
                'SELECT folder_id,refresh_interval_ms FROM monitor_node WHERE id=$1 AND user_id=$2',
                [id, user],
            )
            if (!node) throw new NotFoundException('Node not found')
            const folder = patch.folderId === undefined ? node.folder_id : patch.folderId
            const refreshIntervalMs =
                patch.refreshIntervalMs === undefined ? node.refresh_interval_ms : patch.refreshIntervalMs
            if (folder) {
                const found = await client.query('SELECT id FROM monitor_folder WHERE id=$1 AND user_id=$2', [
                    folder,
                    user,
                ])
                if (!found.rowCount) throw new NotFoundException('Folder not found')
            }
            const moved = node.folder_id !== folder
            await client.query(
                'UPDATE monitor_node SET name=COALESCE($2,name), folder_id=$3, refresh_interval_ms=$4 WHERE id=$1',
                [id, patch.name, folder, refreshIntervalMs],
            )
            if (patch.refreshIntervalMs !== undefined) {
                this.nodeQuota.setInterval(id, refreshIntervalMs ?? null)
            }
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
            if (table === 'monitor_node') this.lastHistoryWrite.delete(id)
            if (removed.rows[0]?.token_hash) this.nodeQuota.forget(removed.rows[0].token_hash, id)
            if (!removed.rowCount) throw new NotFoundException('Item not found')
            return { ok: true }
        })
    }

    async live(user: string, id: string) {
        const {
            rows: [node],
        } = await this.database.pool.query(
            'SELECT sample_at AS at,metrics,refresh_interval_ms AS "refreshIntervalMs" FROM monitor_node WHERE id=$1 AND user_id=$2',
            [id, user],
        )
        if (!node) throw new NotFoundException('Node not found')
        return {
            at: node.at,
            metrics: node.metrics,
            ...(node.refreshIntervalMs != null ? { refreshIntervalMs: node.refreshIntervalMs } : {}),
        }
    }

    async history(user: string, id: string, range: MonitorHistoryRange, key: string) {
        const { series, ...window } = await this.series(user, id, range, [key])
        return { ...window, points: series[key] }
    }

    async series(user: string, id: string, range: MonitorHistoryRange, keys: string[]) {
        const {
            rows: [node],
        } = await this.database.pool.query(
            'SELECT id,refresh_interval_ms FROM monitor_node WHERE id=$1 AND user_id=$2',
            [id, user],
        )
        if (!node) throw new NotFoundException('Node not found')
        const now = Date.now()
        const relative = typeof range === 'string'
        const end = relative ? now : Date.parse(range.to)
        const start = relative ? now - monitorRangeSeconds(range) * 1000 : Date.parse(range.from)
        if (end > now + 60_000) throw new BadRequestException('The end time must be in the past')
        const seconds = (end - start) / 1000
        const fastCadence = node.refresh_interval_ms != null && node.refresh_interval_ms <= 1000
        const minResolution = start < now - 86_400_000 ? 60 : fastCadence ? 1 : 2
        const automatic = historyResolutions.find((step) => step >= Math.max(minResolution, seconds / 1500)) ?? 3600
        const cadence = keys.every((key) => key.startsWith('workload.')) ? 10 : fastCadence ? 1 : 2
        const preset = relative ? presetResolution[seconds] : undefined
        const effectivePreset = preset === 2 && fastCadence ? 1 : preset
        const resolution = Math.max(cadence, effectivePreset ?? automatic)
        const from = new Date(start)
        const to = new Date(end)
        type Point = { at: Date; value: number; min: number; max: number }
        const series: Record<string, Point[]> = Object.fromEntries(keys.map((key) => [key, []]))
        const result = { from, to, resolutionSeconds: resolution, series }
        if (end < now - monitorRangeLimit * 1000) return result
        const { rows } = await this.database.pool.query(
            `WITH readings AS (
                SELECT at, key, v AS total, 1 AS samples, v AS low, v AS high FROM monitor_sample
                CROSS JOIN unnest($2::text[]) AS keys(key)
                CROSS JOIN LATERAL (SELECT (readings->>key)::float8 AS v OFFSET 0) r
                WHERE node_id=$1 AND at >= $3 AND at <= $4 AND r.v IS NOT NULL
                UNION ALL
                SELECT at, key,(s->>0)::float8,(s->>1)::int,(s->>2)::float8,(s->>3)::float8 FROM monitor_minute
                CROSS JOIN unnest($2::text[]) AS keys(key)
                CROSS JOIN LATERAL (SELECT statistics->key AS s OFFSET 0) r
                WHERE node_id=$1 AND at >= $3 AND at <= $4::timestamptz - interval '1 minute' AND r.s IS NOT NULL
             )
             SELECT GREATEST(date_bin(make_interval(secs=>$5),at,timestamptz '2000-01-01'), $3::timestamptz) AS at, key,
                SUM(total)/SUM(samples) AS value, MIN(low) AS min, MAX(high) AS max
             FROM readings GROUP BY 1,2 ORDER BY 1`,
            [id, keys, from, to, resolution],
        )
        for (const { key, at, value, min, max } of rows) series[key].push({ at, value, min, max })
        return result
    }
}
