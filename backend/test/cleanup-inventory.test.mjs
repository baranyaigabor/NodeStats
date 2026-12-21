import assert from 'node:assert/strict'
import test from 'node:test'
import {
    CLEANUP_PROTECTED_REASON,
    CleanupInventoryResourceSchema,
    CleanupInventoryViewSchema,
} from '@fullstack-starter/shared'
import { inventoryRevision, inventoryView, selectionChanges } from '../dist/monitor/cleanup/cleanup-inventory.js'
import { CleanupStore } from '../dist/monitor/cleanup/cleanup-store.js'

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
