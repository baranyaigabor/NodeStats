import assert from 'node:assert/strict'
import test from 'node:test'
import { attachAlertEvidence, extractAlertEvidence } from '@fullstack-starter/shared'
import { AlertEngine } from '../dist/monitor/alerts/alert-engine.js'
import { collectAlertEvidence } from '../dist/monitor/alerts/evidence/evidence-collector.service.js'
import {
    matchesProcessName,
    processCandidatesFromSample,
    rankRecentChanges,
    resolveEvidenceRule,
    selectTopProcesses,
} from '../dist/monitor/alerts/evidence/evidence-ranking.js'

const MINUTE = 60_000
const T0 = Date.UTC(2026, 11, 24, 12, 0, 0)
const ACCOUNT_A = 'user-a'
const ACCOUNT_B = 'user-b'
const NODE_A = '11111111-1111-4111-8111-111111111111'
const NODE_B = '22222222-2222-4222-8222-222222222222'
const NODE_C = '33333333-3333-4333-8333-333333333333'

function createInMemoryPool(fixtures = {}) {
    const nodes = new Map(
        (
            fixtures.nodes ?? [
                { id: NODE_A, user_id: ACCOUNT_A },
                { id: NODE_B, user_id: ACCOUNT_A },
                { id: NODE_C, user_id: ACCOUNT_B },
            ]
        ).map((node) => [node.id, node]),
    )
    const processMinutes = fixtures.processMinutes ?? []
    const sections = fixtures.sections ?? []
    const driftEvents = fixtures.driftEvents ?? []
    const commands = fixtures.commands ?? []
    const cleanupJobs = fixtures.cleanupJobs ?? []
    const uptimeEvents = fixtures.uptimeEvents ?? []
    const uptimeChecks = new Map((fixtures.uptimeChecks ?? []).map((check) => [check.id, check]))
    const queries = []

    const ownsNode = (userId, nodeId) => {
        const node = nodes.get(nodeId)
        return Boolean(node && node.user_id === userId)
    }

    return {
        queries,
        async query(sql, params = []) {
            queries.push({ sql, params })
            if (fixtures.onQuery) {
                const overridden = await fixtures.onQuery(sql, params)
                if (overridden !== undefined) return overridden
            }

            if (sql.includes('FROM monitor_process_minute')) {
                const [userId, nodeId] = params
                if (!ownsNode(userId, nodeId)) return { rows: [] }
                const matching = processMinutes
                    .filter((row) => row.node_id === nodeId)
                    .filter((row) => {
                        const ms = row.bucket_start.getTime()
                        if (params.length === 4) {
                            return ms >= params[2].getTime() && ms <= params[3].getTime()
                        }
                        return ms <= params[2].getTime()
                    })
                    .sort((a, b) => b.bucket_start.getTime() - a.bucket_start.getTime())
                return { rows: matching.slice(0, 1) }
            }

            if (sql.includes('FROM monitor_node_section')) {
                const [userId, nodeId] = params
                if (!ownsNode(userId, nodeId)) return { rows: [] }
                const matching = sections.filter(
                    (row) =>
                        row.user_id === userId &&
                        row.node_id === nodeId &&
                        row.name === 'processSample' &&
                        row.status === 'ok' &&
                        row.payload !== null,
                )
                return { rows: matching.slice(0, 1) }
            }

            if (sql.includes('FROM monitor_drift_event')) {
                const [userId, nodeId, from, to, limit] = params
                if (!ownsNode(userId, nodeId)) return { rows: [] }
                const matching = driftEvents
                    .filter(
                        (row) =>
                            row.node_id === nodeId &&
                            row.detected_at.getTime() >= from.getTime() &&
                            row.detected_at.getTime() <= to.getTime(),
                    )
                    .sort((a, b) => b.detected_at.getTime() - a.detected_at.getTime())
                return { rows: matching.slice(0, limit) }
            }

            if (sql.includes('FROM monitor_command')) {
                const [userId, nodeId, from, to, limit] = params
                if (!ownsNode(userId, nodeId)) return { rows: [] }
                const matching = commands
                    .filter((row) => {
                        const eventAt = row.started_at ?? row.created_at
                        return (
                            row.user_id === userId &&
                            row.node_id === nodeId &&
                            eventAt.getTime() >= from.getTime() &&
                            eventAt.getTime() <= to.getTime()
                        )
                    })
                    .map((row) => ({ ...row, event_at: row.started_at ?? row.created_at }))
                    .sort((a, b) => b.event_at.getTime() - a.event_at.getTime())
                return { rows: matching.slice(0, limit) }
            }

            if (sql.includes('FROM monitor_cleanup_job')) {
                const [userId, nodeId, from, to, limit] = params
                if (!ownsNode(userId, nodeId)) return { rows: [] }
                const matching = cleanupJobs
                    .filter((row) => {
                        const eventAt = row.finished_at ?? row.started_at ?? row.created_at
                        return (
                            row.user_id === userId &&
                            row.node_id === nodeId &&
                            eventAt.getTime() >= from.getTime() &&
                            eventAt.getTime() <= to.getTime()
                        )
                    })
                    .map((row) => ({ ...row, event_at: row.finished_at ?? row.started_at ?? row.created_at }))
                    .sort((a, b) => b.event_at.getTime() - a.event_at.getTime())
                return { rows: matching.slice(0, limit) }
            }

            if (sql.includes('FROM monitor_uptime_event')) {
                const [userId, nodeId, from, to, limit] = params
                if (!ownsNode(userId, nodeId)) return { rows: [] }
                const matching = uptimeEvents
                    .filter((row) => {
                        const check = uptimeChecks.get(row.check_id)
                        return (
                            check &&
                            check.node_id === nodeId &&
                            row.node_id === nodeId &&
                            (row.kind === 'down' || row.kind === 'tls_error') &&
                            row.at.getTime() >= from.getTime() &&
                            row.at.getTime() <= to.getTime()
                        )
                    })
                    .map((row) => ({
                        kind: row.kind,
                        at: row.at,
                        check_name: uptimeChecks.get(row.check_id).name,
                    }))
                    .sort((a, b) => b.at.getTime() - a.at.getTime())
                return { rows: matching.slice(0, limit) }
            }

            throw new Error(`Unexpected SQL in test pool: ${sql}`)
        },
    }
}

function silentLogger() {
    const warnings = []
    return {
        warnings,
        warn(message) {
            warnings.push(message)
        },
    }
}

test('resolveEvidenceRule maps host rules and process rules, ignoring unrelated rule families', () => {
    assert.deepEqual(resolveEvidenceRule('cpu'), { resource: 'cpu', isOffline: false })
    assert.deepEqual(resolveEvidenceRule('gpu'), { resource: 'cpu', isOffline: false })
    assert.deepEqual(resolveEvidenceRule('memory'), { resource: 'memory', isOffline: false })
    assert.deepEqual(resolveEvidenceRule('disk'), { resource: 'disk', isOffline: false })
    assert.deepEqual(resolveEvidenceRule('upload'), { resource: 'network', isOffline: false })
    assert.deepEqual(resolveEvidenceRule('download'), { resource: 'network', isOffline: false })
    assert.deepEqual(resolveEvidenceRule('offline'), { resource: 'cpu', isOffline: true })

    assert.deepEqual(
        resolveEvidenceRule('process:rule-1:node-1', {
            observationData: { condition: 'memoryAbove', processName: 'java' },
        }),
        { resource: 'memory', isOffline: false, watchedProcessName: 'java' },
    )
    assert.deepEqual(resolveEvidenceRule('process:rule-2:node-1', { ruleName: 'postgres' }), {
        resource: 'cpu',
        isOffline: false,
        watchedProcessName: 'postgres',
    })

    for (const ignored of [
        'memory_growth:proc-1',
        'prometheus:11111111-1111-4111-8111-111111111111',
        'uptime:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222',
        'auth:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222',
        'hardware_health:smart',
        'restart:workload.docker.api',
    ]) {
        assert.equal(resolveEvidenceRule(ignored), null)
    }
})

test('loadtest driving CPU rule appears first and memory/disk/network routing sorts by the rule resource', async () => {
    const pool = createInMemoryPool({
        processMinutes: [
            {
                node_id: NODE_A,
                bucket_start: new Date(T0 - 30_000),
                sample_count: 3,
                rows: [
                    {
                        name: 'loadtest',
                        cpuAvg: 580,
                        cpuPeak: 640,
                        memoryPeak: 100_000,
                        diskBytes: 100,
                        networkBytes: 50,
                        maxProcesses: 4,
                        seenSamples: 3,
                    },
                    {
                        name: 'java',
                        cpuAvg: 40,
                        cpuPeak: 55,
                        memoryPeak: 8_000_000_000,
                        diskBytes: 500,
                        networkBytes: 100,
                        maxProcesses: 1,
                        seenSamples: 3,
                    },
                    {
                        name: 'backup',
                        cpuAvg: 20,
                        cpuPeak: 25,
                        memoryPeak: 200_000_000,
                        diskBytes: 900_000_000,
                        networkBytes: 200,
                        maxProcesses: 1,
                        seenSamples: 3,
                    },
                    {
                        name: 'nginx',
                        cpuAvg: 15,
                        cpuPeak: 22,
                        memoryPeak: 50_000_000,
                        diskBytes: 1_000,
                        networkBytes: 50_000_000,
                        maxProcesses: 2,
                        seenSamples: 3,
                    },
                ],
            },
        ],
    })

    const cpu = await collectAlertEvidence(pool, { userId: ACCOUNT_A, nodeId: NODE_A, rule: 'cpu', atMs: T0 })
    assert.equal(cpu.resource, 'cpu')
    assert.equal(cpu.staleAgeSeconds, undefined)
    assert.deepEqual(
        cpu.topProcesses.map((p) => p.name),
        ['loadtest', 'java', 'backup'],
    )

    const mem = await collectAlertEvidence(pool, { userId: ACCOUNT_A, nodeId: NODE_A, rule: 'memory', atMs: T0 })
    assert.equal(mem.resource, 'memory')
    assert.equal(mem.topProcesses[0].name, 'java')

    const disk = await collectAlertEvidence(pool, { userId: ACCOUNT_A, nodeId: NODE_A, rule: 'disk', atMs: T0 })
    assert.equal(disk.resource, 'disk')
    assert.equal(disk.topProcesses[0].name, 'backup')

    const upload = await collectAlertEvidence(pool, { userId: ACCOUNT_A, nodeId: NODE_A, rule: 'upload', atMs: T0 })
    assert.equal(upload.resource, 'network')
    assert.equal(upload.topProcesses[0].name, 'nginx')

    const download = await collectAlertEvidence(pool, { userId: ACCOUNT_A, nodeId: NODE_A, rule: 'download', atMs: T0 })
    assert.equal(download.resource, 'network')
    assert.equal(download.topProcesses[0].name, 'nginx')
})

test('data older than 60s is ignored for non-offline rules while offline keeps last known with staleAgeSeconds', async () => {
    const staleAt = new Date(T0 - 95_000)
    const pool = createInMemoryPool({
        processMinutes: [
            {
                node_id: NODE_A,
                bucket_start: staleAt,
                sample_count: 2,
                rows: [
                    {
                        name: 'ffmpeg',
                        cpuAvg: 320,
                        cpuPeak: 400,
                        memoryPeak: 500_000_000,
                        diskBytes: 1000,
                        networkBytes: 0,
                        maxProcesses: 1,
                        seenSamples: 2,
                    },
                ],
            },
        ],
        sections: [
            {
                user_id: ACCOUNT_A,
                node_id: NODE_A,
                name: 'processSample',
                status: 'ok',
                collected_at: new Date(T0 - 75_000),
                received_at: new Date(T0 - 70_000),
                payload: {
                    processes: [
                        {
                            pid: 99,
                            started: '123',
                            name: 'stale-fallback',
                            cpu: 99,
                            memory: 1000,
                            canQuit: true,
                        },
                    ],
                },
            },
        ],
    })

    const live = await collectAlertEvidence(pool, { userId: ACCOUNT_A, nodeId: NODE_A, rule: 'cpu', atMs: T0 })
    assert.equal(live, null)

    const offline = await collectAlertEvidence(pool, { userId: ACCOUNT_A, nodeId: NODE_A, rule: 'offline', atMs: T0 })
    assert.ok(offline)
    assert.equal(offline.resource, 'cpu')
    assert.equal(offline.staleAgeSeconds, 95)
    assert.equal(offline.topProcesses[0].name, 'ffmpeg')
})

test('processSample fallback groups by appName and strips command lines, paths, PIDs, and users', async () => {
    const pool = createInMemoryPool({
        sections: [
            {
                user_id: ACCOUNT_A,
                node_id: NODE_A,
                name: 'processSample',
                status: 'ok',
                collected_at: new Date(T0 - 20_000),
                received_at: new Date(T0 - 19_000),
                payload: {
                    processes: [
                        {
                            pid: 10,
                            started: '1',
                            name: 'Chrome Helper',
                            appName: 'Google Chrome',
                            cpu: 180,
                            memory: 400_000,
                            canQuit: true,
                            diskRead: 100,
                            diskWritten: 50,
                            networkReceivedPerSec: 10,
                            networkSentPerSec: 20,
                            exe: '/Applications/Chrome',
                            command: 'chrome --api-key=secret-token',
                            user: 'alice',
                            parentPid: 1,
                        },
                        {
                            pid: 11,
                            started: '2',
                            name: 'Chrome Renderer',
                            appName: 'Google Chrome',
                            cpu: 120,
                            memory: 200_000,
                            canQuit: true,
                        },
                    ],
                },
            },
        ],
    })

    const evidence = await collectAlertEvidence(pool, { userId: ACCOUNT_A, nodeId: NODE_A, rule: 'cpu', atMs: T0 })
    assert.ok(evidence)
    assert.equal(evidence.topProcesses.length, 1)
    assert.deepEqual(evidence.topProcesses[0], {
        name: 'Google Chrome',
        cpuPercent: 300,
        memoryBytes: 600_000,
        diskBytes: 150,
        networkBytes: 30,
        instances: 2,
    })

    // Direct helper check for privacy fields.
    const projected = selectTopProcesses(
        processCandidatesFromSample([
            {
                pid: 1,
                started: '1',
                name: 'worker',
                cpu: 10,
                memory: 20,
                command: 'worker --secret=123',
                exe: '/opt/worker',
            },
        ]),
        'cpu',
    )
    assert.equal('command' in projected[0], false)
    assert.equal('exe' in projected[0], false)
    assert.equal('pid' in projected[0], false)
})

test('matchesProcessName enforces boundaries and handles regex metacharacters safely', () => {
    assert.equal(matchesProcessName('container api updated 1.4 -> 1.5', ['api']), true)
    assert.equal(matchesProcessName('capitalization changed', ['api']), false)
    assert.equal(matchesProcessName('python3.11 restarted', ['python3.11']), true)
    assert.equal(matchesProcessName('python3X11 restarted', ['python3.11']), false)
    assert.equal(matchesProcessName('build c++ runner', ['c++']), true)
})

test('rankRecentChanges filters to 30m before alert, boosts matching process changes, and caps at 3', () => {
    const ranked = rankRecentChanges(
        [
            { kind: 'cleanup', atMs: T0 - 2 * MINUTE, summary: 'Cleanup run (succeeded)', subject: 'cleanup' },
            { kind: 'uptimeFailure', atMs: T0 - 3 * MINUTE, summary: 'Uptime check web down', subject: 'web' },
            { kind: 'command', atMs: T0 - 4 * MINUTE, summary: 'Benchmark (succeeded)', subject: 'benchmark' },
            {
                kind: 'drift',
                atMs: T0 - 10 * MINUTE,
                summary: 'container api image updated 1.4.2 → 1.5.0',
                subject: 'api',
            },
            {
                kind: 'containerRestart',
                atMs: T0 - 14 * MINUTE,
                summary: 'container postgres restarted',
                subject: 'postgres',
            },
            { kind: 'drift', atMs: T0 - 31 * MINUTE, summary: 'api too old', subject: 'api' },
            { kind: 'drift', atMs: T0 + 1_000, summary: 'api in the future', subject: 'api' },
        ],
        {
            alertAtMs: T0,
            topProcessNames: ['api'],
            watchedProcessName: 'postgres',
        },
    )

    assert.equal(ranked.length, 3)
    assert.equal(ranked[0].subject, 'api')
    assert.equal(ranked[1].subject, 'postgres')
    assert.equal(ranked[2].subject, 'cleanup')
    assert.ok(ranked.every((entry) => entry.summary !== 'api too old' && entry.summary !== 'api in the future'))
})

test('collectAlertEvidence aggregates drift, commands, cleanup, and uptime failures within 30m', async () => {
    const checkId = '44444444-4444-4444-8444-444444444444'
    const pool = createInMemoryPool({
        processMinutes: [
            {
                node_id: NODE_A,
                bucket_start: new Date(T0 - 10_000),
                sample_count: 1,
                rows: [
                    {
                        name: 'api',
                        cpuAvg: 250,
                        cpuPeak: 250,
                        memoryPeak: 1000,
                        diskBytes: 0,
                        networkBytes: 0,
                        maxProcesses: 1,
                        seenSamples: 1,
                    },
                ],
            },
        ],
        driftEvents: [
            {
                node_id: NODE_A,
                category: 'docker',
                subject: 'docker/api',
                attribute: 'image',
                change: 'changed',
                old_value: '1.4.2',
                new_value: '1.5.0',
                detected_at: new Date(T0 - 6 * MINUTE),
            },
            {
                node_id: NODE_A,
                category: 'docker',
                subject: 'docker/worker',
                attribute: 'restartCount',
                change: 'changed',
                old_value: '1',
                new_value: '2',
                detected_at: new Date(T0 - 5 * MINUTE),
            },
        ],
        commands: [
            {
                user_id: ACCOUNT_A,
                node_id: NODE_A,
                kind: 'workloadAction',
                label: 'api',
                state: 'succeeded',
                started_at: new Date(T0 - 7 * MINUTE),
                created_at: new Date(T0 - 7 * MINUTE),
            },
        ],
        cleanupJobs: [
            {
                user_id: ACCOUNT_A,
                node_id: NODE_A,
                mode: 'execute',
                status: 'succeeded',
                finished_at: new Date(T0 - 4 * MINUTE),
                started_at: new Date(T0 - 4 * MINUTE),
                created_at: new Date(T0 - 4 * MINUTE),
            },
        ],
        uptimeChecks: [{ id: checkId, node_id: NODE_A, name: 'api-health' }],
        uptimeEvents: [
            { check_id: checkId, node_id: NODE_A, kind: 'down', at: new Date(T0 - 2 * MINUTE) },
            { check_id: checkId, node_id: NODE_A, kind: 'recovered', at: new Date(T0 - 1 * MINUTE) },
        ],
    })

    const evidence = await collectAlertEvidence(pool, { userId: ACCOUNT_A, nodeId: NODE_A, rule: 'cpu', atMs: T0 })
    assert.ok(evidence)
    assert.equal(evidence.topProcesses[0].name, 'api')
    assert.equal(evidence.recentChanges.length, 3)
    // Process-matching changes (api / api-health) are boosted ahead of unrelated events (cleanup 4m ago, worker 5m ago),
    // ordered by recency among matches.
    assert.equal(evidence.recentChanges[0].kind, 'uptimeFailure')
    assert.equal(evidence.recentChanges[0].subject, 'api-health')
    assert.equal(evidence.recentChanges[1].kind, 'drift')
    assert.equal(evidence.recentChanges[1].subject, 'api')
    assert.match(evidence.recentChanges[1].summary, /1\.4\.2 → 1\.5\.0/)
    assert.equal(evidence.recentChanges[2].kind, 'command')
    assert.equal(evidence.recentChanges[2].subject, 'api')

    // Command query must never select args or result.
    const commandQuery = pool.queries.find((q) => q.sql.includes('FROM monitor_command'))
    assert.ok(commandQuery)
    assert.equal(/\bc\.args\b/.test(commandQuery.sql), false)
    assert.equal(/\bc\.result\b/.test(commandQuery.sql), false)
})

test('strict account and node isolation prevents leaking another account or node data', async () => {
    const checkB = '55555555-5555-4555-8555-555555555555'
    const checkC = '66666666-6666-4666-8666-666666666666'
    const pool = createInMemoryPool({
        processMinutes: [
            {
                node_id: NODE_B,
                bucket_start: new Date(T0 - 10_000),
                sample_count: 1,
                rows: [
                    {
                        name: 'node-b-secret',
                        cpuAvg: 900,
                        cpuPeak: 900,
                        memoryPeak: 1000,
                        diskBytes: 0,
                        networkBytes: 0,
                        maxProcesses: 1,
                        seenSamples: 1,
                    },
                ],
            },
            {
                node_id: NODE_C,
                bucket_start: new Date(T0 - 10_000),
                sample_count: 1,
                rows: [
                    {
                        name: 'other-account-secret',
                        cpuAvg: 999,
                        cpuPeak: 999,
                        memoryPeak: 1000,
                        diskBytes: 0,
                        networkBytes: 0,
                        maxProcesses: 1,
                        seenSamples: 1,
                    },
                ],
            },
        ],
        driftEvents: [
            {
                node_id: NODE_B,
                category: 'docker',
                subject: 'docker/node-b',
                attribute: 'image',
                change: 'changed',
                old_value: '1',
                new_value: '2',
                detected_at: new Date(T0 - 2 * MINUTE),
            },
            {
                node_id: NODE_C,
                category: 'docker',
                subject: 'docker/other-account',
                attribute: 'image',
                change: 'changed',
                old_value: '1',
                new_value: '2',
                detected_at: new Date(T0 - 2 * MINUTE),
            },
        ],
        commands: [
            {
                user_id: ACCOUNT_A,
                node_id: NODE_B,
                kind: 'selfUpdate',
                label: 'node-b-update',
                state: 'succeeded',
                created_at: new Date(T0 - 2 * MINUTE),
            },
            {
                user_id: ACCOUNT_B,
                node_id: NODE_C,
                kind: 'selfUpdate',
                label: 'account-b-update',
                state: 'succeeded',
                created_at: new Date(T0 - 2 * MINUTE),
            },
            // Mismatched user_id on NODE_A must never leak either.
            {
                user_id: ACCOUNT_B,
                node_id: NODE_A,
                kind: 'selfUpdate',
                label: 'cross-account-on-a',
                state: 'succeeded',
                created_at: new Date(T0 - 2 * MINUTE),
            },
        ],
        uptimeChecks: [
            { id: checkB, node_id: NODE_B, name: 'check-b' },
            { id: checkC, node_id: NODE_C, name: 'check-c' },
        ],
        uptimeEvents: [
            { check_id: checkB, node_id: NODE_B, kind: 'down', at: new Date(T0 - 2 * MINUTE) },
            { check_id: checkC, node_id: NODE_C, kind: 'down', at: new Date(T0 - 2 * MINUTE) },
        ],
    })

    const onNodeA = await collectAlertEvidence(pool, { userId: ACCOUNT_A, nodeId: NODE_A, rule: 'cpu', atMs: T0 })
    assert.equal(onNodeA, null)

    const wrongAccount = await collectAlertEvidence(pool, { userId: ACCOUNT_A, nodeId: NODE_C, rule: 'cpu', atMs: T0 })
    assert.equal(wrongAccount, null)

    // Every single query executed must scope strictly by BOTH user_id AND node_id.
    assert.ok(pool.queries.length > 0)
    for (const q of pool.queries) {
        assert.match(q.sql, /user_id\s*=\s*\$1/)
        assert.match(q.sql, /node_id\s*=\s*\$2/)
        assert.equal(q.params[0], ACCOUNT_A)
    }
})

test('500ms timeout and query errors fail open with warnings and never delay or reject', async () => {
    const logger = silentLogger()
    const slowPool = {
        query: () =>
            new Promise(() => {
                // Intentionally never resolves.
            }),
    }
    const started = Date.now()
    const timedOut = await collectAlertEvidence(
        slowPool,
        { userId: ACCOUNT_A, nodeId: NODE_A, rule: 'cpu', atMs: T0 },
        { timeoutMs: 50, logger },
    )
    const elapsed = Date.now() - started
    assert.equal(timedOut, null)
    assert.ok(elapsed < 300, `expected fast timeout fail-open, took ${elapsed}ms`)
    assert.ok(logger.warnings.some((message) => message.includes('timed out')))

    const errorLogger = silentLogger()
    const failingPool = {
        query: async () => {
            throw new Error('database unavailable')
        },
    }
    const failed = await collectAlertEvidence(
        failingPool,
        { userId: ACCOUNT_A, nodeId: NODE_A, rule: 'cpu', atMs: T0 },
        { timeoutMs: 500, logger: errorLogger },
    )
    assert.equal(failed, null)
    assert.ok(errorLogger.warnings.some((message) => message.includes('database unavailable')))

    // Partial failure: drift fails, process history still succeeds.
    const partialLogger = silentLogger()
    const partialPool = createInMemoryPool({
        processMinutes: [
            {
                node_id: NODE_A,
                bucket_start: new Date(T0 - 15_000),
                sample_count: 1,
                rows: [
                    {
                        name: 'loadtest',
                        cpuAvg: 400,
                        cpuPeak: 400,
                        memoryPeak: 1000,
                        diskBytes: 0,
                        networkBytes: 0,
                        maxProcesses: 1,
                        seenSamples: 1,
                    },
                ],
            },
        ],
        onQuery: async (sql) => {
            if (sql.includes('monitor_drift_event')) throw new Error('drift read error')
            return undefined
        },
    })
    const partial = await collectAlertEvidence(
        partialPool,
        { userId: ACCOUNT_A, nodeId: NODE_A, rule: 'cpu', atMs: T0 },
        { timeoutMs: 500, logger: partialLogger },
    )
    assert.ok(partial)
    assert.equal(partial.topProcesses[0].name, 'loadtest')
    assert.ok(partialLogger.warnings.some((message) => message.includes('drift read error')))
})

test('AlertEngine collects evidence once before insertEvent, preserves existing data keys, and fails open', async () => {
    const order = []
    let insertedEvents = []

    function createFakeClient(initialState = 'ok') {
        return {
            release() {},
            async query(sql, params = []) {
                if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] }
                if (sql.includes('FROM monitor_alert_settings')) return { rows: [] }
                if (sql.includes('FROM monitor_alert_mute')) return { rows: [] }
                if (sql.includes('FROM monitor_notification_channel')) return { rows: [] }
                if (sql.includes('FROM monitor_alert_state')) {
                    return {
                        rows: [
                            {
                                rule_key: params[1]?.[0] ?? 'cpu',
                                node_key: params[2]?.[0] ?? NODE_A,
                                node_id: NODE_A,
                                state: initialState,
                                episode: initialState === 'firing' ? 1 : 0,
                                pending_ms: 0,
                                last_observed_at: initialState === 'firing' ? new Date(T0 - 10_000) : null,
                                last_kind: initialState === 'firing' ? 'breached' : null,
                                last_known_at: initialState === 'firing' ? new Date(T0 - 10_000) : null,
                                since: initialState === 'firing' ? new Date(T0 - 10_000) : null,
                                last_value: null,
                                detail: null,
                                announced_episode: 0,
                                last_notified_at: null,
                                snoozed_until: null,
                            },
                        ],
                    }
                }
                if (sql.includes('INSERT INTO monitor_alert_event')) {
                    order.push('insertEvent')
                    insertedEvents.push({ rule: params[3], transition: params[5], data: params[12] })
                    return { rows: [{ id: 'event-1' }] }
                }
                if (sql.includes('INSERT INTO monitor_alert_state')) return { rows: [] }
                return { rows: [] }
            },
        }
    }

    const sampleEvidence = {
        kind: 'evidence',
        collectedAt: new Date(T0).toISOString(),
        resource: 'cpu',
        topProcesses: [
            { name: 'loadtest', cpuPercent: 500, memoryBytes: 100, diskBytes: 0, networkBytes: 0, instances: 1 },
        ],
        recentChanges: [],
    }
    const existingData = {
        kind: 'memory_growth',
        growthBytesPerHour: 123_456,
    }

    let collectCalls = 0
    const evidenceService = {
        async collect(input) {
            collectCalls += 1
            order.push(`collect:${input.rule}`)
            return sampleEvidence
        },
    }

    const engine = new AlertEngine({ pool: { connect: async () => createFakeClient('ok') } }, evidenceService)
    await engine.apply(
        ACCOUNT_A,
        [
            {
                rule: 'cpu',
                nodeId: NODE_A,
                nodeName: 'web-1',
                params: { forDurationMs: 0, maxGapMs: 60_000, noData: 'keep' },
                observe: (_prev, at) => ({ kind: 'breached', at, value: 97, detail: 'CPU 97%.', data: existingData }),
            },
        ],
        T0,
    )

    assert.equal(collectCalls, 1)
    assert.deepEqual(order, ['collect:cpu', 'insertEvent'])
    assert.equal(insertedEvents.length, 1)
    assert.equal(insertedEvents[0].data.kind, 'memory_growth')
    assert.equal(insertedEvents[0].data.growthBytesPerHour, 123_456)
    assert.deepEqual(extractAlertEvidence(insertedEvents[0].data), sampleEvidence)

    // Verify attachAlertEvidence preserves keys when existing data is empty too.
    assert.deepEqual(attachAlertEvidence(null, sampleEvidence), { evidence: sampleEvidence })

    // Resolved transition does NOT collect evidence.
    order.length = 0
    insertedEvents = []
    collectCalls = 0
    const resolveEngine = new AlertEngine(
        { pool: { connect: async () => createFakeClient('firing') } },
        evidenceService,
    )
    await resolveEngine.apply(
        ACCOUNT_A,
        [
            {
                rule: 'cpu',
                nodeId: NODE_A,
                nodeName: 'web-1',
                params: { forDurationMs: 0, maxGapMs: 60_000, noData: 'keep' },
                observe: (_prev, at) => ({ kind: 'healthy', at, detail: 'CPU normal.' }),
            },
        ],
        T0,
    )
    assert.equal(collectCalls, 0)
    assert.deepEqual(order, ['insertEvent'])
    assert.equal(insertedEvents[0].data, null)

    // Throwing evidence collector still lets the alert event insert normally.
    insertedEvents = []
    const failingEvidence = {
        async collect() {
            throw new Error('boom')
        },
    }
    const failOpenEngine = new AlertEngine({ pool: { connect: async () => createFakeClient('ok') } }, failingEvidence)
    await failOpenEngine.apply(
        ACCOUNT_A,
        [
            {
                rule: 'cpu',
                nodeId: NODE_A,
                nodeName: 'web-1',
                params: { forDurationMs: 0, maxGapMs: 60_000, noData: 'keep' },
                observe: (_prev, at) => ({ kind: 'breached', at, value: 98, detail: 'CPU 98%.' }),
            },
        ],
        T0,
    )
    assert.equal(insertedEvents.length, 1)
    assert.equal(insertedEvents[0].transition, 'firing')
    assert.equal(insertedEvents[0].data, null)
})
