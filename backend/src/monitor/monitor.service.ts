import {
    BadRequestException,
    ConflictException,
    GoneException,
    Injectable,
    NotFoundException,
    Optional,
    UnauthorizedException,
} from '@nestjs/common'
import { randomBytes, randomInt } from 'node:crypto'
import type { PoolClient } from 'pg'
import {
    MONITOR_BACKFILL_MAX_AGE_MS,
    MONITOR_BACKFILL_MAX_FUTURE_MS,
    MONITOR_TASK_LIST_MAX_AGE_MS,
    MONITOR_TASK_LIST_MAX_BYTES,
    MONITOR_TASK_VIEWER_LEASE_SECONDS,
    WATCHED_PROCESSES_LIMIT,
    WATCHED_PROCESS_NAME_MAX_LEN,
    MonitorTaskListSchema,
    MonitorWorkloadLevelSchema,
    deduplicateMonitorNodes,
    mergeBackfillWindows,
    supportsTaskManager,
    monitorRangeSeconds,
    monitorWorkloadMarker,
    monitorWorkloadControl,
    monitorWorkloadStorage,
    sameMonitorHost,
    type MonitorBackfillRequest,
    type MonitorBackfillResult,
    type MonitorBackfillWindow,
    type MonitorBacklogStatus,
    type MonitorHistoryRange,
    type MonitorIdentity,
    type MonitorMetric,
    type MonitorSample,
    type MonitorTasks,
    type MonitorTaskTarget,
    type ProcessActionArgs,
    type StartupItemActionArgs,
    type WorkloadActionInput,
    type WorkloadActions,
} from '@fullstack-starter/shared'
import { CacheService } from '../cache/cache.service.js'
import { NodeQuota } from './node-quota.js'
import { deviceCredentialFor, hashSecret, nodeCredentialHash } from './credential.js'
import { eligibleWorkload } from './workload-actions.js'
import { CommandService } from './control/command-service.js'
import { reportFreshnessMs } from './control/control.constants.js'
import { SampleSectionRegistry } from './sections/section-sink.js'
import { MemoryHistory } from './anomaly/memory-history.js'
import {
    exposeCapabilities,
    tasksSupported,
    type TaskState,
    type TreeControlColumns,
} from './control/node-control-state.js'
import { DatabaseService } from '../database/database.service.js'
import { readSeries } from './history/series-reader.js'
import { retentionPolicyFromEnvironment } from './rollup/retention-policy.js'

const treeColumns = `id,name,platform,workload,hostname,arch,os_version AS "osVersion",folder_id AS "folderId",position,refresh_interval_ms AS "refreshIntervalMs",last_seen AS "lastSeen",capabilities AS "capabilityReport",capabilities_seen_at AS "capabilitiesSeenAt",control_seen_at AS "controlSeenAt",COALESCE(task_state->'desktopApp' = 'true'::jsonb,false) AS "desktopApp"`

const controlColumns = 'user_id,capabilities,capabilities_seen_at,control_seen_at,last_seen'

/**
 * Filters sample metrics into the numeric readings map stored in `monitor_sample.readings`.
 * Null readings are omitted and workload metrics are gated by `includeWorkloads`.
 */
export function filterSampleReadings(
    metrics: readonly MonitorMetric[],
    includeWorkloads: boolean,
): Record<string, number> {
    const readings: Record<string, number> = {}
    for (const { key, value, scope } of metrics) {
        if (value === null) continue
        if (
            key.startsWith('workload.') &&
            !(
                includeWorkloads &&
                (/[.](allocated|host)$/.test(key) ||
                    (key.endsWith('.used') && monitorWorkloadStorage.test(key)) ||
                    (/[.](cpu|memory)[.]used$/.test(key) &&
                        (scope === 'Kubernetes deployment' || MonitorWorkloadLevelSchema.safeParse(scope).success)))
            )
        ) {
            continue
        }
        readings[key] = value
    }
    return readings
}

export const TASK_LIST_LEASE_KEY_PREFIX = 'monitor:tasks:lease:'

/** Extensible hook for additional watched process name sources (e.g. B2's `monitor_process_rule`). */
export type ProcessWatchProvider = (nodeId: string, client: PoolClient) => Promise<readonly string[]>

/**
 * Normalizes, deduplicates (preserving first-seen order), and caps the watched process names
 * delivered to a node agent.
 */
export function normalizeProcessWatches(names: readonly string[], limit = WATCHED_PROCESSES_LIMIT): string[] {
    const seen = new Set<string>()
    const result: string[] = []
    for (const raw of names) {
        const name = raw.trim()
        if (!name || name.length > WATCHED_PROCESS_NAME_MAX_LEN || seen.has(name)) continue
        seen.add(name)
        result.push(name)
        if (result.length >= limit) break
    }
    return result
}

@Injectable()
export class MonitorService {
    private readonly lastHistoryWrite = new Map<string, number>()
    private readonly fallbackTaskLeases = new Map<string, number>()
    private readonly extraProcessWatchProviders: ProcessWatchProvider[] = []
    private readonly backlogStatus = new Map<string, MonitorBacklogStatus>()
    private readonly retentionPolicy = retentionPolicyFromEnvironment(process.env)
    constructor(
        private readonly database: DatabaseService,
        private readonly nodeQuota: NodeQuota,
        private readonly control: CommandService,
        private readonly sections: SampleSectionRegistry,
        @Optional() private readonly memoryHistory?: MemoryHistory,
        @Optional() private readonly cache?: CacheService,
    ) {}

    /**
     * Registers an additional source of watched process names for ingest responses.
     * B2 can plug in `monitor_process_rule` here without modifying the ingest loop.
     */
    registerProcessWatchProvider(provider: ProcessWatchProvider): void {
        this.extraProcessWatchProviders.push(provider)
    }

    /**
     * Collects up to {@link WATCHED_PROCESSES_LIMIT} deduplicated watched process names for a node
     * from `monitor_anomaly_watch` and any registered extra providers.
     */
    async processWatchesForNode(client: PoolClient, nodeId: string): Promise<string[]> {
        const { rows } = await client.query<{ process_name: string }>(
            `SELECT process_name FROM monitor_anomaly_watch
             WHERE node_id=$1
             ORDER BY created_at ASC, id ASC
             LIMIT $2`,
            [nodeId, WATCHED_PROCESSES_LIMIT],
        )
        const names: string[] = rows.map((row) => row.process_name)
        for (const provider of this.extraProcessWatchProviders) {
            const extra = await provider(nodeId, client)
            names.push(...extra)
        }
        return normalizeProcessWatches(names, WATCHED_PROCESSES_LIMIT)
    }

    private taskListLeaseKey(nodeId: string): string {
        return `${TASK_LIST_LEASE_KEY_PREFIX}${nodeId}`
    }

    async renewTaskListLease(nodeId: string): Promise<void> {
        const key = this.taskListLeaseKey(nodeId)
        if (this.cache) {
            try {
                await this.cache.set(key, '1', MONITOR_TASK_VIEWER_LEASE_SECONDS)
                this.fallbackTaskLeases.delete(nodeId)
                return
            } catch {
                // Fall back to in-memory lease when Redis is unavailable.
            }
        }
        this.fallbackTaskLeases.set(nodeId, Date.now() + MONITOR_TASK_VIEWER_LEASE_SECONDS * 1000)
    }

    async isTaskListLeaseActive(nodeId: string, now = Date.now()): Promise<boolean> {
        const key = this.taskListLeaseKey(nodeId)
        if (this.cache) {
            try {
                const value = await this.cache.get(key)
                if (value !== null) return true
                this.fallbackTaskLeases.delete(nodeId)
                return false
            } catch {
                // Fall back to in-memory lease when Redis is unavailable.
            }
        }
        const expiresAt = this.fallbackTaskLeases.get(nodeId)
        if (expiresAt === undefined) return false
        if (expiresAt <= now) {
            this.fallbackTaskLeases.delete(nodeId)
            return false
        }
        return true
    }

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

    async editTree<T>(user: string, work: (client: PoolClient) => Promise<T>) {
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
                [code, hashSecret(secret), hashSecret(deviceCredentialFor(secret)), identity],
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
            const bound = await this.bindDevice(client, user, pair.identity as MonitorIdentity, pair.token_hash)
            await client.query('UPDATE monitor_pair SET node_id=$1 WHERE code=$2', [bound.nodeId, code])
            return bound
        })
    }

    /**
     * Binds a device credential hash to a node of the account inside an open tree edit. A host that is already
     * known keeps its node and its history, anything else gets a new node. Pairing and enrollment share this step.
     */
    async bindDevice(client: PoolClient, user: string, identity: MonitorIdentity, tokenHash: string) {
        const { name, platform, workload, hostname, arch, osVersion } = identity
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
            const matches = existing.rows.filter((row) => sameMonitorHost(row, { platform, workload, hostname, arch }))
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
                    [keeper.id, tokenHash, platform, hostname ?? null, arch ?? null, osVersion ?? null],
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
                    for (const table of ['monitor_rollup_minute', 'monitor_rollup_hour']) {
                        await client.query(
                            `INSERT INTO ${table}(node_id,key,bucket_start,total,samples,low,high,sketch)
                             SELECT $1,key,bucket_start,total,samples,low,high,sketch FROM ${table} WHERE node_id=$2
                             ON CONFLICT DO NOTHING`,
                            [keeper.id, dup.id],
                        )
                    }
                    await client.query('DELETE FROM monitor_node WHERE id=$1 AND user_id=$2', [dup.id, user])
                    this.nodeQuota.forget(dup.tokenHash)
                }
                return { nodeId: keeper.id }
            }
        }
        const {
            rows: [node],
        } = await client.query(
            `INSERT INTO monitor_node(user_id,name,platform,workload,hostname,arch,os_version,token_hash,position)
             SELECT $1,$2,$3,$4,$5,$6,$7,$8,COALESCE(MAX(position)+1,0)
             FROM monitor_node WHERE user_id=$1 AND folder_id IS NULL RETURNING id`,
            [user, name, platform, workload, hostname, arch, osVersion, tokenHash],
        )
        return { nodeId: node.id }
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
        const token = deviceCredentialFor(secret)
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
                `SELECT id,platform,workload,task_state,sample_at,refresh_interval_ms,${controlColumns} FROM monitor_node WHERE token_hash=$1 FOR UPDATE`,
                [tokenHash],
            )
            if (!node) {
                this.nodeQuota.forget(tokenHash)
                throw new UnauthorizedException('Invalid node credential')
            }
            this.nodeQuota.remember(tokenHash, node.id, node.refresh_interval_ms ?? null)
            const refreshMeta = node.refresh_interval_ms != null ? { refreshIntervalMs: node.refresh_interval_ms } : {}
            const leaseMeta =
                tasksSupported(node) && (await this.isTaskListLeaseActive(node.id)) ? { taskList: 'full' as const } : {}
            const processWatches = tasksSupported(node) ? await this.processWatchesForNode(client, node.id) : []
            const watchMeta = processWatches.length > 0 ? { processWatches } : {}
            const sampleTime = timestamp.getTime()
            if (node.sample_at && sampleTime === new Date(node.sample_at).getTime()) {
                return { ok: true, ...refreshMeta, ...leaseMeta, ...watchMeta }
            }
            const fastHistory = node.refresh_interval_ms != null && node.refresh_interval_ms < 1000
            const prevWrite = fastHistory ? (this.lastHistoryWrite.get(node.id) ?? 0) : 0
            if (!fastHistory || prevWrite === 0 || sampleTime - prevWrite >= 1000) {
                const includeWorkloads =
                    !node.sample_at ||
                    Math.floor(sampleTime / 10_000) > Math.floor(new Date(node.sample_at).getTime() / 10_000)
                const readings = filterSampleReadings(sample.metrics, includeWorkloads)
                const inserted = await client.query(
                    'INSERT INTO monitor_sample(node_id,at,readings) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
                    [node.id, timestamp, readings],
                )
                if (!inserted.rowCount) return { ok: true, ...refreshMeta, ...leaseMeta, ...watchMeta }
                if (fastHistory) this.lastHistoryWrite.set(node.id, sampleTime)
            }

            const now = Date.now()
            const ingestAgeWindow = Math.max(15_000, (node.refresh_interval_ms ?? 2_000) * 2 + 6_000)
            const desktopApp = supportsTaskManager({ ...node, desktopApp: sample.desktopApp })
            const fresh = Math.abs(age) < ingestAgeWindow && tasksSupported(node)
            const report = fresh ? sample.tasks : undefined
            const workloadReport = fresh ? sample.workloadControl : undefined
            const state: TaskState | null =
                desktopApp || report || workloadReport
                    ? {
                          at: report ? now : 0,
                          processes: report?.processes ?? [],
                          ...(desktopApp ? { desktopApp } : {}),
                          ...(workloadReport ? { control: { at: now } } : {}),
                      }
                    : null
            const saved = await client.query(
                `UPDATE monitor_node SET last_seen=now(), sample_at=$2, metrics=$3, task_state=$4
                 WHERE id=$1 AND (sample_at IS NULL OR sample_at < $2)`,
                [node.id, timestamp, JSON.stringify(sample.metrics), state],
            )
            if (!saved.rowCount) return { ok: true, ...refreshMeta, ...leaseMeta, ...watchMeta }
            if (sample.backlog && sample.backlog.pendingSamples > 0) {
                this.backlogStatus.set(node.id, sample.backlog)
            } else {
                this.backlogStatus.delete(node.id)
            }
            if (fresh && sample.taskList) {
                const taskListJson = JSON.stringify(sample.taskList)
                if (Buffer.byteLength(taskListJson) <= MONITOR_TASK_LIST_MAX_BYTES) {
                    await client.query(
                        `INSERT INTO monitor_node_task_list(node_id, collected_at, payload)
                         VALUES ($1, $2, $3::jsonb)
                         ON CONFLICT (node_id) DO UPDATE
                         SET collected_at = EXCLUDED.collected_at, payload = EXCLUDED.payload
                         WHERE monitor_node_task_list.collected_at <= EXCLUDED.collected_at`,
                        [node.id, new Date(now), taskListJson],
                    )
                }
            }
            void this.memoryHistory?.track(node.id, sample)
            await this.sections.ingest({ client, node, sample, receivedAt: new Date(now) })
            const handoff = await this.control.handleSample(client, {
                node,
                sample,
                taskReport: report,
                workloadReport,
                now: new Date(now),
            })
            return {
                ok: true,
                ...refreshMeta,
                ...leaseMeta,
                ...watchMeta,
                ...(handoff.task ? { task: handoff.task } : {}),
                ...(handoff.workloadCommand ? { workloadCommand: handoff.workloadCommand } : {}),
            }
        })
    }

    /**
     * Replays buffered outage samples for an authenticated node with strict idempotency via
     * `monitor_backfill_receipt` and zero side effects on live state, alerts, commands, or sections.
     */
    async backfill(authorization: string | undefined, payload: MonitorBackfillRequest): Promise<MonitorBackfillResult> {
        const tokenHash = nodeCredentialHash(authorization)
        if (!tokenHash) throw new UnauthorizedException('Invalid node credential')
        return this.transaction(async (client) => {
            const {
                rows: [node],
            } = await client.query<{ id: string; refresh_interval_ms: number | null }>(
                'SELECT id,refresh_interval_ms FROM monitor_node WHERE token_hash=$1 FOR KEY SHARE',
                [tokenHash],
            )
            if (!node) {
                this.nodeQuota.forget(tokenHash)
                throw new UnauthorizedException('Invalid node credential')
            }
            this.nodeQuota.remember(tokenHash, node.id, node.refresh_interval_ms ?? null)
            const receipt = await client.query(
                `INSERT INTO monitor_backfill_receipt(node_id,segment_id,received_at)
                 VALUES ($1,$2,now())
                 ON CONFLICT (node_id,segment_id) DO NOTHING`,
                [node.id, payload.segmentId],
            )
            if (!receipt.rowCount) {
                return {
                    status: 'duplicate',
                    stored: 0,
                    duplicate: payload.samples.length,
                    rejected: 0,
                }
            }
            const now = Date.now()
            let stored = 0
            let duplicate = 0
            let rejected = 0
            let earliestAt: Date | null = null
            let latestAt: Date | null = null
            const seenWorkloadBuckets = new Set<number>()
            for (const sample of payload.samples) {
                const timestamp = new Date(sample.at)
                const sampleTime = timestamp.getTime()
                const age = now - sampleTime
                if (
                    !Number.isFinite(sampleTime) ||
                    age < -MONITOR_BACKFILL_MAX_FUTURE_MS ||
                    age > MONITOR_BACKFILL_MAX_AGE_MS
                ) {
                    rejected++
                    continue
                }
                const workloadBucket = Math.floor(sampleTime / 10_000)
                const includeWorkloads = !seenWorkloadBuckets.has(workloadBucket)
                if (includeWorkloads) seenWorkloadBuckets.add(workloadBucket)
                const readings = filterSampleReadings(sample.metrics, includeWorkloads)
                const inserted = await client.query(
                    'INSERT INTO monitor_sample(node_id,at,readings) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
                    [node.id, timestamp, readings],
                )
                if (inserted.rowCount) {
                    stored++
                    if (!earliestAt || sampleTime < earliestAt.getTime()) earliestAt = timestamp
                    if (!latestAt || sampleTime > latestAt.getTime()) latestAt = timestamp
                } else duplicate++
            }
            await client.query(
                `UPDATE monitor_backfill_receipt
                 SET earliest_at=$3, latest_at=$4, stored_count=$5
                 WHERE node_id=$1 AND segment_id=$2`,
                [node.id, payload.segmentId, earliestAt, latestAt, stored],
            )
            return { status: 'accepted', stored, duplicate, rejected }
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
        const inventory = `(WITH storage AS MATERIALIZED (
            SELECT coalesce(jsonb_object_agg(reading->>'key', reading->'value'), '{}'::jsonb) AS by_key
            FROM jsonb_array_elements(metrics) reading
            WHERE reading->>'key' ~ $4 AND reading->>'unit' = 'B'
              AND CASE WHEN jsonb_typeof(reading->'value') = 'number'
                       THEN (reading->>'value')::numeric >= 0 END
        ), controls AS MATERIALIZED (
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
        const now = Date.now()
        return {
            ...tree,
            nodes: deduplicateMonitorNodes(
                tree.nodes.map((node: TreeControlColumns & { id: string }) => {
                    const exposed = exposeCapabilities(node, now)
                    const backlog = this.backlogStatus.get(node.id)
                    return backlog ? { ...exposed, backlog } : exposed
                }),
            ),
        }
    }

    async tasks(user: string, id: string): Promise<MonitorTasks> {
        const {
            rows: [node],
        } = await this.database.pool.query(
            `SELECT platform,workload,task_state,refresh_interval_ms,${controlColumns} FROM monitor_node WHERE id=$1 AND user_id=$2`,
            [id, user],
        )
        if (!node || !tasksSupported(node)) throw new NotFoundException('Task Manager is unavailable for this node')
        await this.renewTaskListLease(id)
        const now = Date.now()
        const capabilities = this.control.capabilityView(node, now)
        const processActionSupported = this.control.supportsProcessAction(id)
        const processDetailsSupported = this.control.supportsProcessDetails(id)
        const {
            rows: [taskListRow],
        } = await this.database.pool.query<{ collected_at: Date | string; payload: unknown }>(
            'SELECT collected_at, payload FROM monitor_node_task_list WHERE node_id=$1 AND collected_at >= $2',
            [id, new Date(now - MONITOR_TASK_LIST_MAX_AGE_MS)],
        )
        if (taskListRow) {
            const collectedAtMs = new Date(taskListRow.collected_at).getTime()
            if (
                Number.isFinite(collectedAtMs) &&
                now - collectedAtMs <= MONITOR_TASK_LIST_MAX_AGE_MS &&
                collectedAtMs <= now + 60_000
            ) {
                const parsed = MonitorTaskListSchema.safeParse(taskListRow.payload)
                if (parsed.success) {
                    return {
                        available: true,
                        processes: parsed.data.processes,
                        totals: parsed.data.totals,
                        truncated: parsed.data.truncated,
                        complete: true,
                        lean: true,
                        job: await this.control.taskJob(id, now),
                        processActionSupported,
                        processDetailsSupported,
                        ...(node.refresh_interval_ms != null ? { refreshIntervalMs: node.refresh_interval_ms } : {}),
                        ...(capabilities ? { capabilities } : {}),
                    }
                }
            }
        }
        const state = node.task_state as TaskState | null
        const available = Boolean(state && now - state.at < reportFreshnessMs(node.refresh_interval_ms))
        return {
            available,
            processes: available ? state!.processes : [],
            job: await this.control.taskJob(id, now),
            processActionSupported,
            processDetailsSupported,
            ...(node.refresh_interval_ms != null ? { refreshIntervalMs: node.refresh_interval_ms } : {}),
            ...(capabilities ? { capabilities } : {}),
        }
    }

    async forceQuit(user: string, id: string, target: MonitorTaskTarget) {
        await this.control.forceQuit(user, id, target)
        return { ok: true }
    }

    async processAction(user: string, id: string, args: ProcessActionArgs) {
        const command = await this.control.processAction(user, id, args)
        return { ok: true, id: command.id, state: command.state }
    }

    startupItemsControl(user: string, id: string) {
        return this.control.startupItemsControl(user, id)
    }

    async startupItemAction(user: string, id: string, args: StartupItemActionArgs) {
        const command = await this.control.startupItemAction(user, id, args)
        return { ok: true, id: command.id, state: command.state }
    }

    startupItemActionStatus(user: string, id: string, commandId: string) {
        return this.control.startupItemActionStatus(user, id, commandId)
    }

    processDetails(user: string, id: string, target: MonitorTaskTarget) {
        return this.control.processDetails(user, id, target)
    }

    processDetailsStatus(user: string, id: string, commandId: string) {
        return this.control.processDetailsStatus(user, id, commandId)
    }

    async workloadActions(user: string, id: string, target: string): Promise<WorkloadActions> {
        const {
            rows: [node],
        } = await this.database.pool.query(
            `SELECT platform,workload,task_state,metrics,refresh_interval_ms,${controlColumns} FROM monitor_node WHERE id=$1 AND user_id=$2`,
            [id, user],
        )
        if (!node || !tasksSupported(node)) throw new NotFoundException('Workload host not found')
        const control = (node.task_state as TaskState | null)?.control
        const now = Date.now()
        const capabilities = this.control.capabilityView(node, now)
        return {
            available: Boolean(
                control &&
                now - control.at < reportFreshnessMs(node.refresh_interval_ms) &&
                (eligibleWorkload(node.metrics, { target, operation: 'logs' }) ||
                    eligibleWorkload(node.metrics, { target, operation: 'start' })),
            ),
            job: await this.control.workloadJob(id, target, now),
            ...(capabilities ? { capabilities } : {}),
        }
    }

    async requestWorkloadAction(user: string, id: string, input: WorkloadActionInput) {
        await this.control.requestWorkload(user, id, input)
        return { ok: true }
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
            if (table === 'monitor_node') {
                this.lastHistoryWrite.delete(id)
                this.fallbackTaskLeases.delete(id)
                this.backlogStatus.delete(id)
            }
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
        const backlog = this.backlogStatus.get(id)
        return {
            at: node.at,
            metrics: node.metrics,
            ...(node.refreshIntervalMs != null ? { refreshIntervalMs: node.refreshIntervalMs } : {}),
            ...(backlog ? { backlog } : {}),
        }
    }

    private async backfillWindows(nodeId: string, startMs: number, endMs: number): Promise<MonitorBackfillWindow[]> {
        if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return []
        const { rows } = await this.database.pool.query<{
            from: Date | string
            to: Date | string
            samples: number | string
        }>(
            `SELECT earliest_at AS "from", latest_at AS "to", stored_count AS samples
             FROM monitor_backfill_receipt
             WHERE node_id=$1
               AND stored_count > 0
               AND earliest_at IS NOT NULL
               AND latest_at IS NOT NULL
               AND latest_at >= $2
               AND earliest_at <= $3
             ORDER BY earliest_at ASC`,
            [nodeId, new Date(startMs), new Date(endMs)],
        )
        return mergeBackfillWindows(
            rows.map((row) => ({
                from: new Date(row.from).toISOString(),
                to: new Date(row.to).toISOString(),
                samples: Number(row.samples),
            })),
        )
    }

    async history(user: string, id: string, range: MonitorHistoryRange, key: string, percentiles = false) {
        const { series, gaps, ...window } = await this.series(user, id, range, [key], percentiles)
        return { ...window, gaps: gaps[key] ?? [], points: series[key] }
    }

    async series(user: string, id: string, range: MonitorHistoryRange, keys: string[], percentiles = false) {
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
        const [result, backfilled] = await Promise.all([
            readSeries(this.database.pool, {
                nodeId: id,
                keys,
                startMs: start,
                endMs: end,
                nowMs: now,
                relativeSeconds: relative ? monitorRangeSeconds(range) : null,
                refreshIntervalMs: node.refresh_interval_ms ?? null,
                percentiles,
                policy: this.retentionPolicy,
            }),
            this.backfillWindows(id, start, end),
        ])
        return backfilled.length > 0 ? { ...result, backfilled } : result
    }
}
