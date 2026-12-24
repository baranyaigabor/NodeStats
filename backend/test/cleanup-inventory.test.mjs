import assert from 'node:assert/strict'
import test from 'node:test'
import {
    CLEANUP_BUNDLES_FEATURE,
    CLEANUP_PROTECTED_REASON,
    CleanupInventoryResourceSchema,
    CleanupInventoryViewSchema,
} from '@fullstack-starter/shared'
import {
    inventoryRevision,
    inventoryView,
    protectedSelectionItems,
    selectionChanges,
} from '../dist/monitor/cleanup/cleanup-inventory.js'
import { CleanupService } from '../dist/monitor/cleanup/cleanup.service.js'
import { CleanupStore } from '../dist/monitor/cleanup/cleanup-store.js'
import { capabilityReport } from './support/control-client.mjs'

const NOW = new Date('2026-12-21T12:00:00.000Z')
const DAY = 86_400_000
const ago = (ms) => new Date(NOW.getTime() - ms).toISOString()
const INSTANCE = 'sha256:0123456789abcdef'

const resource = (kind, name, facts, overrides = {}) =>
    CleanupInventoryResourceSchema.parse({
        id: `docker/local/_/${kind}/${name}`,
        kind,
        engine: 'docker',
        name,
        instance: INSTANCE,
        estimatedBytes: 1000,
        inUse: false,
        executable: true,
        ...(facts === undefined ? {} : { facts }),
        ...overrides,
    })

const stored = (resources, overrides = {}) => ({
    revision: inventoryRevision(resources),
    collectedAt: NOW,
    receivedAt: NOW,
    complete: true,
    engines: { docker: 'available', kubernetes: 'unsupported' },
    systemLog: 'unsupported',
    summary: [],
    resources,
    ...overrides,
})

test('every resource of the view carries its assessment, and the view is a valid contract value', () => {
    const rollback = resource('image', 'app:rollback', {
        repository: 'app',
        tag: 'rollback',
        pullable: false,
        createdAt: ago(30 * DAY),
    })
    const cache = resource('buildCache', 'cache-1', {
        createdAt: ago(50 * DAY),
        lastUsedAt: ago(41 * DAY),
        usageCount: 2,
    })
    const view = inventoryView(stored([rollback, cache]), NOW)
    assert.equal(CleanupInventoryViewSchema.safeParse(view).success, true)
    const byId = new Map(view.resources.map((item) => [item.id, item]))
    assert.equal(byId.get(rollback.id).assessment.level, 'high')
    assert.equal(byId.get(rollback.id).assessment.recommended, false)
    assert.equal(byId.get(cache.id).assessment.level, 'safe')
    assert.equal(byId.get(cache.id).assessment.recommended, true)
    assert.equal(byId.get(cache.id).selectable, true)
})

test('a protected object is not selectable, is refused as a change, and is never recommended', () => {
    const kept = resource('image', 'app:keep', {
        repository: 'app',
        tag: 'keep',
        pullable: true,
        keep: true,
        createdAt: ago(60 * DAY),
    })
    const inventory = stored([kept])
    const [view] = inventoryView(inventory, NOW).resources
    assert.equal(view.selectable, false)
    assert.equal(view.blockedReason, CLEANUP_PROTECTED_REASON)
    assert.equal(view.assessment.level, 'protected')
    assert.equal(view.assessment.recommended, false)
    assert.deepEqual(selectionChanges([{ id: kept.id, instance: INSTANCE }], inventory), [
        { id: kept.id, change: 'notSelectable' },
    ])
})

test('a stale inventory lists the assessment but nothing in it is selectable or recommended', () => {
    const cache = resource('buildCache', 'cache-old', { createdAt: ago(50 * DAY), lastUsedAt: ago(41 * DAY) })
    const view = inventoryView(stored([cache], { receivedAt: new Date(NOW.getTime() - 2 * 3_600_000) }), NOW)
    assert.equal(view.state, 'stale')
    const [item] = view.resources
    assert.equal(item.selectable, false)
    assert.equal(item.blockedReason, 'The inventory is stale')
    assert.equal(item.assessment.level, 'safe')
    assert.equal(item.assessment.recommended, false)
})

test('a version 1 inventory stays conservative: every object is medium with no evidence', () => {
    const cache = resource('buildCache', 'v1-cache')
    const image = resource('image', 'app:v1')
    const view = inventoryView(stored([cache, image]), NOW)
    assert.equal(CleanupInventoryViewSchema.safeParse(view).success, true)
    for (const item of view.resources) {
        assert.equal(item.assessment.level, 'medium', item.id)
        assert.equal(item.assessment.reasons[0].code, 'noEvidence', item.id)
        assert.equal(item.assessment.recommended, false, item.id)
    }
})

test('projects and repositories of a version 2 inventory reach the assessment', () => {
    const data = resource('volume', 'shop_db', {
        composeProject: 'shop',
        composeService: 'db',
        createdAt: ago(5 * DAY),
    })
    const withProjects = inventoryView(stored([data], { projects: [{ name: 'shop', running: 1, stopped: 0 }] }), NOW)
    assert.equal(withProjects.resources[0].assessment.reasons[0].code, 'volumeOfLiveProject')
    const without = inventoryView(stored([data]), NOW)
    assert.notEqual(without.resources[0].assessment.reasons[0].code, 'volumeOfLiveProject')
})

test('facts and assessment are not part of the inventory revision', () => {
    const bare = resource('image', 'app:1', undefined)
    const rich = resource('image', 'app:1', {
        repository: 'app',
        tag: '1',
        pullable: true,
        createdAt: ago(DAY),
        keep: true,
    })
    assert.equal(inventoryRevision([bare]), inventoryRevision([rich]))
})

test('the store keeps the projects and repositories of a version 2 inventory and reads version 1 without them', async () => {
    const writes = []
    const client = {
        query: async (sql, params) => {
            writes.push({ sql, params })
            return { rows: [], rowCount: 0 }
        },
    }
    const store = new CleanupStore(undefined)
    const projects = [{ name: 'shop', running: 1, stopped: 2 }]
    const repositories = [{ name: 'app', runningTags: ['1'], newestTag: '1' }]
    await store.saveInventory(
        client,
        'node-1',
        stored([resource('image', 'app:1', { repository: 'app', tag: '1' })], { projects, repositories }),
    )
    await store.saveInventory(client, 'node-1', stored([resource('image', 'app:1')]))
    const [version2, version1] = writes.map((write) => write.params)
    assert.equal(version2[9], JSON.stringify(projects))
    assert.equal(version2[10], JSON.stringify(repositories))
    assert.equal(version1[9], null, 'a version 1 inventory stores no projects')
    assert.equal(version1[10], null, 'a version 1 inventory stores no repositories')

    const reader = {
        query: async () => ({
            rows: [
                {
                    revision: 'r',
                    collected_at: NOW,
                    received_at: NOW,
                    complete: true,
                    engines: { docker: 'available', kubernetes: 'unsupported' },
                    system_log: 'unsupported',
                    summary: [],
                    resources: [resource('image', 'app:1', { repository: 'app', tag: '1', keep: true })],
                    projects,
                    repositories,
                },
            ],
        }),
    }
    const read = await store.inventory(reader, 'node-1')
    assert.deepEqual(read.projects, projects)
    assert.deepEqual(read.repositories, repositories)
    assert.equal(read.resources[0].facts.keep, true)

    const legacy = await store.inventory(
        {
            query: async () => ({
                rows: [{ ...(await reader.query()).rows[0], projects: null, repositories: null }],
            }),
        },
        'node-1',
    )
    assert.equal(legacy.projects, undefined)
    assert.equal(legacy.repositories, undefined)
})

test('user pins and pattern protections block inventory selection and return structured PROTECTED entries', () => {
    const img = resource('image', 'api:latest', {
        repository: 'api',
        tag: 'latest',
        pullable: true,
        createdAt: ago(60 * DAY),
    })
    const vol = resource('volume', 'shop_data', { composeProject: 'shop', createdAt: ago(60 * DAY) })
    const cache = resource('buildCache', 'cache-1', { createdAt: ago(60 * DAY), lastUsedAt: ago(41 * DAY) })
    const kept = resource('image', 'app:keep', { pullable: true, keep: true, createdAt: ago(60 * DAY) })
    const inv = stored([img, vol, cache, kept])
    const protections = [
        { id: '11111111-1111-4111-8111-111111111111', kind: 'imageRepository', value: 'api' },
        { id: '22222222-2222-4222-8222-222222222222', kind: 'composeProjectVolume', value: 'shop' },
        { id: '33333333-3333-4333-8333-333333333333', kind: 'item', value: cache.id },
    ]
    const view = inventoryView(inv, NOW, protections)
    assert.equal(CleanupInventoryViewSchema.safeParse(view).success, true)
    const byId = new Map(view.resources.map((item) => [item.id, item]))
    assert.equal(byId.get(img.id).selectable, false)
    assert.equal(byId.get(img.id).blockedReason, 'Protected by pattern: every image of api')
    assert.equal(byId.get(img.id).assessment.level, 'protected')
    assert.equal(byId.get(vol.id).selectable, false)
    assert.equal(byId.get(vol.id).blockedReason, 'Protected by pattern: every volume of project shop')
    assert.equal(byId.get(cache.id).selectable, false)
    assert.equal(byId.get(cache.id).blockedReason, 'Pinned by user')
    assert.equal(byId.get(kept.id).blockedReason, CLEANUP_PROTECTED_REASON)

    const found = protectedSelectionItems(
        [img, vol, cache, kept, { id: 'docker/local/_/image/missing:1' }].map(({ id }) => ({ id })),
        inv,
        protections,
    )
    assert.deepEqual(found, [
        {
            id: img.id,
            source: 'pattern',
            reason: 'Protected by pattern: every image of api',
            protectionId: '11111111-1111-4111-8111-111111111111',
        },
        {
            id: vol.id,
            source: 'pattern',
            reason: 'Protected by pattern: every volume of project shop',
            protectionId: '22222222-2222-4222-8222-222222222222',
        },
        {
            id: cache.id,
            source: 'pin',
            reason: 'Pinned by user',
            protectionId: '33333333-3333-4333-8333-333333333333',
        },
        {
            id: kept.id,
            source: 'label',
            reason: CLEANUP_PROTECTED_REASON,
            protectionId: null,
        },
    ])

    // Exact pin protects even when the object is missing from the current inventory
    const missingPin = {
        id: '44444444-4444-4444-8444-444444444444',
        kind: 'item',
        value: 'docker/local/_/image/missing:1',
    }
    assert.deepEqual(protectedSelectionItems([{ id: missingPin.value }], inv, [missingPin]), [
        {
            id: missingPin.value,
            source: 'pin',
            reason: 'Pinned by user',
            protectionId: missingPin.id,
        },
    ])
})

test('CleanupStore scopes protection reads, writes, and deletes by account and node', async () => {
    const calls = []
    const db = {
        query: async (sql, params) => {
            calls.push({ sql, params })
            if (sql.includes('RETURNING')) {
                return {
                    rows: [
                        {
                            id: '11111111-1111-4111-8111-111111111111',
                            kind: params[2],
                            value: params[3],
                            label: params[4],
                            created_at: NOW,
                        },
                    ],
                }
            }
            if (sql.startsWith('DELETE')) return { rowCount: 1 }
            return {
                rows: [
                    {
                        id: '11111111-1111-4111-8111-111111111111',
                        kind: 'item',
                        value: 'docker/local/_/image/api:1',
                        label: 'api:1',
                        created_at: NOW,
                    },
                ],
            }
        },
    }
    const store = new CleanupStore(undefined)
    const added = await store.addProtection(db, 'user-a', 'node-1', {
        kind: 'item',
        value: 'docker/local/_/image/api:1',
        label: 'api:1',
    })
    assert.equal(added.createdAt, NOW.toISOString())
    const list = await store.protections(db, 'user-a', 'node-1')
    assert.equal(list.length, 1)
    assert.equal(await store.deleteProtection(db, 'user-a', 'node-1', added.id), true)
    assert.ok(calls.every((call) => call.params[0] === 'user-a' && call.params[1] === 'node-1'))
})

test('bundles are exposed on inventory view, gated by cleanupBundles.v1, and blocked by protections', () => {
    const ctr = resource('stoppedContainer', 'old-app', {
        createdAt: ago(30 * DAY),
        finishedAt: ago(20 * DAY),
        exitCode: 0,
        writableBytes: 0,
        restartPolicy: 'no',
    })
    const img = resource(
        'image',
        'old-app:dev',
        {
            repository: 'old-app',
            tag: 'dev',
            pullable: true,
            usedBy: [ctr.id],
            usedByRunning: 0,
            createdAt: ago(30 * DAY),
        },
        { inUse: true, estimatedBytes: 4000 },
    )
    const vol = resource(
        'volume',
        'old-app_cache',
        { usedBy: [ctr.id], usedByRunning: 0, createdAt: ago(30 * DAY) },
        { inUse: true, estimatedBytes: 2000 },
    )
    const inv = stored([ctr, img, vol])

    // Older agent without cleanupBundles.v1
    const oldView = inventoryView(inv, NOW, [], {}, { bundlesSupported: false })
    assert.equal(CleanupInventoryViewSchema.safeParse(oldView).success, true)
    assert.equal(oldView.bundlesSupported, false)
    assert.equal(oldView.bundles.length, 1)
    const oldById = new Map(oldView.resources.map((item) => [item.id, item]))
    assert.equal(oldById.get(img.id).selectable, false)
    assert.equal(oldById.get(img.id).blockedReason, 'The object is in use')
    assert.deepEqual(
        selectionChanges(
            [ctr, img].map(({ id }) => ({ id, instance: INSTANCE })),
            inv,
            [],
            {
                bundlesSupported: false,
            },
        ),
        [{ id: img.id, change: 'inUse' }],
    )

    // Capable agent with cleanupBundles.v1
    const newView = inventoryView(inv, NOW, [], {}, { bundlesSupported: true })
    assert.equal(CleanupInventoryViewSchema.safeParse(newView).success, true)
    assert.equal(newView.bundlesSupported, true)
    const newById = new Map(newView.resources.map((item) => [item.id, item]))
    assert.equal(newById.get(img.id).selectable, true)
    assert.equal(newById.get(vol.id).selectable, true)
    assert.equal(newById.get(img.id).assessment.bundleId, ctr.id)

    // All holders present -> valid
    assert.deepEqual(
        selectionChanges(
            [vol, img, ctr].map(({ id }) => ({ id, instance: INSTANCE })),
            inv,
            [],
            {
                bundlesSupported: true,
            },
        ),
        [],
    )
    // Missing holding container -> refused as inUse
    assert.deepEqual(
        selectionChanges(
            [img, vol].map(({ id }) => ({ id, instance: INSTANCE })),
            inv,
            [],
            {
                bundlesSupported: true,
            },
        ),
        [
            { id: img.id, change: 'inUse' },
            { id: vol.id, change: 'inUse' },
        ],
    )
    // Protected member -> refused as notSelectable; protected holder blocks dependent too
    const pinVol = [{ id: '11111111-1111-4111-8111-111111111111', kind: 'item', value: vol.id }]
    assert.deepEqual(
        selectionChanges(
            [ctr, img, vol].map(({ id }) => ({ id, instance: INSTANCE })),
            inv,
            pinVol,
            {
                bundlesSupported: true,
            },
        ),
        [{ id: vol.id, change: 'notSelectable' }],
    )
    const pinCtr = [{ id: '22222222-2222-4222-8222-222222222222', kind: 'item', value: ctr.id }]
    assert.deepEqual(
        selectionChanges(
            [ctr, img].map(({ id }) => ({ id, instance: INSTANCE })),
            inv,
            pinCtr,
            {
                bundlesSupported: true,
            },
        ),
        [
            { id: ctr.id, change: 'notSelectable' },
            { id: img.id, change: 'notSelectable' },
        ],
    )
})

test('CleanupService gates bundles on cleanupBundles.v1, blocks protected members, and orders dry runs by dependency', async () => {
    const NODE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const currentNow = new Date()
    const currentAgo = (ms) => new Date(currentNow.getTime() - ms).toISOString()
    const ctr = resource('stoppedContainer', 'old-app', {
        createdAt: currentAgo(30 * DAY),
        finishedAt: currentAgo(20 * DAY),
        exitCode: 0,
        writableBytes: 0,
        restartPolicy: 'no',
    })
    const img = resource(
        'image',
        'old-app:dev',
        { repository: 'old-app', tag: 'dev', pullable: true, usedBy: [ctr.id], usedByRunning: 0 },
        { inUse: true, estimatedBytes: 4000 },
    )
    const vol = resource(
        'volume',
        'old-app_data',
        { usedBy: [ctr.id], usedByRunning: 0 },
        { inUse: true, estimatedBytes: 2000 },
    )
    const cache = resource('buildCache', 'cache-1', {
        createdAt: currentAgo(40 * DAY),
        lastUsedAt: currentAgo(20 * DAY),
    })
    const inv = stored([cache, vol, img, ctr], { collectedAt: currentNow, receivedAt: currentNow })

    let activeProtections = []
    let dispatched = []
    const store = {
        reader: {},
        transaction: async (fn) => fn({}),
        lockNode: async () => undefined,
        inventory: async () => inv,
        protections: async () => activeProtections,
        observations: async () => ({ lastSeenRunning: new Map(), historySince: null }),
        regrets: async () => [],
        hasActiveJob: async () => false,
        load: async () => undefined,
        insertJob: async (_client, job, items) => {
            dispatched.push({ job, items })
        },
        itemsOf: async (_db, _nodeId, ids) =>
            new Map(ids.map((id) => [id, dispatched.find((entry) => entry.job.id === id)?.items ?? []])),
        linksOf: async () => ({ retries: new Map(), approvals: new Map() }),
    }
    const nodes = {
        loadForUser: async () => ({
            id: NODE,
            user_id: 'owner',
            task_state: null,
            refresh_interval_ms: 5000,
            last_seen: currentNow,
            capabilities: capabilityReport({ policy: { cleanup: true } }),
            capabilities_seen_at: currentNow,
            control_seen_at: currentNow,
        }),
    }
    const commands = {
        dispatch: async (_userId, _nodeId, request) => {
            dispatched.push({ command: request })
        },
    }
    let connection = { ready: true, features: new Set([CLEANUP_BUNDLES_FEATURE]) }
    const registry = { get: () => connection }
    const service = new CleanupService(store, nodes, commands, registry)

    // Capable agent: inventory reports bundlesSupported: true and dry run orders container -> image -> volume -> buildCache
    const view = await service.inventory('owner', NODE)
    assert.equal(view.bundlesSupported, true)
    assert.equal(view.bundles.length, 1)

    const job = await service.dryRun('owner', NODE, {
        items: [cache, vol, img, ctr].map(({ id }) => ({ id, instance: INSTANCE })),
    })
    assert.deepEqual(
        job.items.map((item) => item.kind),
        ['stoppedContainer', 'image', 'volume', 'buildCache'],
    )
    assert.deepEqual(
        dispatched.at(-1).command.args.items.map((item) => item.kind),
        ['stoppedContainer', 'image', 'volume', 'buildCache'],
    )

    // Protection still blocks a bundle member with 409 PROTECTED
    activeProtections = [{ id: '33333333-3333-4333-8333-333333333333', kind: 'item', value: img.id }]
    await assert.rejects(
        () =>
            service.dryRun('owner', NODE, {
                items: [ctr, img].map(({ id }) => ({ id, instance: INSTANCE })),
            }),
        (error) => error.getResponse?.().code === 'PROTECTED',
    )
    activeProtections = []

    // Older agent without cleanupBundles.v1: refused with INVENTORY_CHANGED (inUse)
    connection = { ready: true, features: new Set(['logStream.v1']) }
    const oldView = await service.inventory('owner', NODE)
    assert.equal(oldView.bundlesSupported, false)
    await assert.rejects(
        () =>
            service.dryRun('owner', NODE, {
                items: [ctr, img].map(({ id }) => ({ id, instance: INSTANCE })),
            }),
        (error) => error.getResponse?.().code === 'INVENTORY_CHANGED',
    )
})
