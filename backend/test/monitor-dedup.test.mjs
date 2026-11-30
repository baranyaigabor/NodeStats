import assert from 'node:assert/strict'
import test from 'node:test'
import { MonitorService } from '../dist/monitor/monitor.service.js'

test('MonitorService.approve reuses existing host node, rotates token, merges duplicates, and tree deduplicates nodes', async () => {
    const queries = []
    const forgotten = []
    const client = {
        async query(sql, params = []) {
            const normalizedSql = sql.replace(/\s+/g, ' ').trim()
            queries.push({ sql: normalizedSql, params })
            if (normalizedSql.includes('FROM monitor_pair WHERE code=$1')) {
                return {
                    rowCount: 1,
                    rows: [
                        {
                            code: 'PAIR1234',
                            token_hash: 'new-token-hash',
                            node_id: null,
                            identity: {
                                name: 'Gabors-MacBook-Pro',
                                platform: 'macos',
                                hostname: 'Gabors-MacBook-Pro',
                                arch: 'aarch64',
                                osVersion: 'macOS 27.2.1',
                            },
                        },
                    ],
                }
            }
            if (normalizedSql.includes('FROM monitor_node WHERE user_id=$1 AND workload IS NULL')) {
                return {
                    rowCount: 3,
                    rows: [
                        {
                            id: 'keeper-id',
                            platform: 'macos',
                            workload: null,
                            hostname: 'Gabors-MacBook-Pro.local',
                            arch: 'aarch64',
                            tokenHash: 'old-keeper-token',
                        },
                        {
                            id: 'dup-id',
                            platform: 'darwin',
                            workload: null,
                            hostname: 'gabors-macbook-pro.local',
                            arch: 'arm64',
                            tokenHash: 'old-dup-token',
                        },
                        {
                            id: 'other-linux-id',
                            platform: 'linux',
                            workload: null,
                            hostname: 'prod-box',
                            arch: 'x86_64',
                            tokenHash: 'other-token',
                        },
                    ],
                }
            }
            if (normalizedSql.includes('FROM monitor_node WHERE user_id=$1) n) AS nodes')) {
                return {
                    rowCount: 1,
                    rows: [
                        {
                            nodes: [
                                {
                                    id: 'stale-id',
                                    name: 'MacBook',
                                    platform: 'macos',
                                    workload: null,
                                    hostname: 'Gabors-MacBook-Pro.local',
                                    arch: 'aarch64',
                                    position: 0,
                                    lastSeen: '2026-11-24T13:12:44.000Z',
                                    workloads: [],
                                },
                                {
                                    id: 'keeper-id',
                                    name: 'Gabors-MacBook-Pro.local',
                                    platform: 'macos',
                                    workload: null,
                                    hostname: 'gabors-macbook-pro',
                                    arch: 'aarch64',
                                    position: 1,
                                    lastSeen: '2026-11-27T00:00:00.000Z',
                                    workloads: [],
                                },
                                {
                                    id: 'other-id',
                                    name: 'Linux Host',
                                    platform: 'linux',
                                    workload: null,
                                    hostname: 'prod-box',
                                    arch: 'x86_64',
                                    position: 2,
                                    lastSeen: null,
                                    workloads: [],
                                },
                            ],
                            folders: [],
                        },
                    ],
                }
            }
            return { rowCount: 1, rows: [] }
        },
        release() {},
    }

    const pool = {
        connect: async () => client,
        query: (sql, params) => client.query(sql, params),
    }
    const quota = {
        forget: (hash) => forgotten.push(hash),
        remember() {},
    }
    const service = new MonitorService({ pool }, quota)

    const approved = await service.approve('user-1', 'PAIR1234')
    assert.deepEqual(approved, { nodeId: 'keeper-id' })
    assert.deepEqual(forgotten, ['old-keeper-token', 'old-dup-token'])

    assert.ok(
        queries.some((q) => q.sql.startsWith('UPDATE monitor_node SET token_hash=$2') && q.params[0] === 'keeper-id'),
    )
    assert.ok(
        queries.some(
            (q) =>
                q.sql.startsWith('INSERT INTO monitor_sample(node_id,at,readings)') &&
                q.params[0] === 'keeper-id' &&
                q.params[1] === 'dup-id',
        ),
    )
    assert.ok(
        queries.some(
            (q) =>
                q.sql.startsWith('INSERT INTO monitor_minute(node_id,at,statistics)') &&
                q.params[0] === 'keeper-id' &&
                q.params[1] === 'dup-id',
        ),
    )
    assert.ok(
        queries.some(
            (q) =>
                q.sql === 'DELETE FROM monitor_node WHERE id=$1 AND user_id=$2' &&
                q.params[0] === 'dup-id' &&
                q.params[1] === 'user-1',
        ),
    )
    assert.equal(
        queries.some((q) => q.sql.startsWith('INSERT INTO monitor_node(')),
        false,
    )

    const tree = await service.tree('user-1')
    assert.deepEqual(
        tree.nodes.map((node) => node.id),
        ['keeper-id', 'other-id'],
    )
})

test('Fleet tree opts into scoped sensor summaries and ordinary navigation omits them', async () => {
    const { MonitorController } = await import('../dist/monitor/monitor.controller.js')
    const { workspaceTreePath } = await import('../../frontend/src/components/monitor/investigation-data.ts')
    const queries = []
    const database = {
        pool: {
            async query(sql, args) {
                queries.push({ sql, args })
                return { rows: [{ nodes: [], folders: [] }] }
            },
        },
    }
    const controller = new MonitorController(new MonitorService(database))
    for (const fleetOpen of [false, true]) {
        const url = new URL(workspaceTreePath(fleetOpen), 'https://workspace.test')
        assert.equal(url.pathname, '/tree')
        await controller.tree({ user: { id: 'account' } }, url.searchParams.get('summary') ?? undefined)
    }
    assert.equal(queries[0].args[0], 'account')
    assert.doesNotMatch(queries[0].sql, /AS utilization/)
    assert.equal(queries[1].args[0], 'account')
    assert.match(queries[1].sql, /AS utilization/)
    assert.match(queries[1].sql, /'temperature'.*jsonb_path_query_first/)
})
