import assert from 'node:assert/strict'
import test from 'node:test'
import { CleanupInventoryResourceSchema } from '@fullstack-starter/shared'
import {
    detectCleanupRegrets,
    extractRunningObservations,
    filterActiveSuggestions,
    toRegretEntries,
} from '../dist/monitor/cleanup/cleanup-history.js'
import { inventoryRevision, inventoryView } from '../dist/monitor/cleanup/cleanup-inventory.js'
import { CleanupStore } from '../dist/monitor/cleanup/cleanup-store.js'

const NOW = new Date('2026-12-24T12:00:00.000Z')
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const resource = (kind, name, facts, overrides = {}) =>
    CleanupInventoryResourceSchema.parse({
        id: `docker/local/_/${kind}/${name}`,
        kind,
        engine: 'docker',
        name,
        instance: `inst-${name}`,
        estimatedBytes: 1024 * 1024,
        inUse: false,
        executable: true,
        ...(facts === undefined ? {} : { facts }),
        ...overrides,
    })

test('extractRunningObservations captures running tags, in-use objects, and workloadInventory entries', () => {
    const usedImg = resource('image', 'api:1.0', { repository: 'api', tag: '1.0', usedByRunning: 1 }, { inUse: true })
    const unusedImg = resource('image', 'old:0.1', { repository: 'old', tag: '0.1', usedByRunning: 0 })
    const usedVol = resource('volume', 'pgdata', {}, { inUse: true })
    const workload = {
        containers: [{ name: 'web-1', image: 'nginx', tag: '1.27' }],
        deployments: [{ namespace: 'default', name: 'worker', containers: [{ name: 'w', image: 'ghcr.io/org/w:2' }] }],
    }

    const observations = extractRunningObservations(
        {
            resources: [usedImg, unusedImg, usedVol],
            repositories: [{ name: 'postgres', runningTags: ['16-alpine'] }],
        },
        workload,
        NOW,
    )
    const keys = new Set(observations.map((entry) => entry.key))
    assert.equal(keys.has('image:postgres:16-alpine'), true)
    assert.equal(keys.has('image:api:1.0'), true)
    assert.equal(keys.has(`id:${usedImg.id}`), true)
    assert.equal(keys.has('image:old:0.1'), false)
    assert.equal(keys.has('volume:pgdata'), true)
    assert.equal(keys.has('container:web-1'), true)
    assert.equal(keys.has('image:nginx:1.27'), true)
    assert.equal(keys.has('image:ghcr.io/org/w:2'), true)
})

test('re-pulled image within 48h triggers regret and stops recommendation in inventoryView', () => {
    const img = resource('image', 'rust:1-bookworm', {
        repository: 'rust',
        tag: '1-bookworm',
        pullable: true,
        createdAt: new Date(NOW.getTime() - 30 * DAY).toISOString(),
    })
    const removals = [
        {
            jobId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            id: img.id,
            kind: 'image',
            name: 'rust:1-bookworm',
            composeProject: null,
            removedAt: new Date(NOW.getTime() - 6 * HOUR),
        },
    ]

    const regrets = detectCleanupRegrets(removals, [img], NOW)
    assert.equal(regrets.length, 1)
    assert.equal(regrets[0].kind, 'image')
    assert.equal(regrets[0].pattern, 'rust:1-bookworm')
    assert.equal(regrets[0].removedJobId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')

    // Reappearing AFTER 48 hours does not trigger a regret
    const late = detectCleanupRegrets(removals, [img], new Date(NOW.getTime() + 43 * HOUR))
    assert.equal(late.length, 0)

    const inv = {
        revision: inventoryRevision([img]),
        collectedAt: NOW,
        receivedAt: NOW,
        complete: true,
        engines: { docker: 'available', kubernetes: 'unsupported' },
        systemLog: 'unsupported',
        summary: [],
        resources: [img],
    }
    const view = inventoryView(inv, NOW, [], {
        regrets: toRegretEntries(
            regrets.map((entry) => ({
                kind: entry.kind,
                pattern: entry.pattern,
                displayName: entry.displayName,
                count: 1,
                lastReappearedAt: entry.lastReappearedAt,
            })),
        ),
    })
    assert.equal(view.resources[0].assessment.recommended, false)
    assert.equal(view.resources[0].assessment.level, 'medium')
    assert.equal(view.resources[0].assessment.reasons[0].code, 'regretted')
    assert.equal(view.resources[0].assessment.reasons[0].text, 'You restored rust:1-bookworm after the last cleanup')
})

test('objects recreated by the same compose project within 5 minutes do NOT trigger regret', () => {
    const vol = resource('volume', 'shop_cache', {
        composeProject: 'shop',
        createdAt: new Date(NOW.getTime() - 3 * MINUTE).toISOString(),
    })
    const removedAt = new Date(NOW.getTime() - 4 * MINUTE)
    const removals = [
        {
            jobId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            id: vol.id,
            kind: 'volume',
            name: 'shop_cache',
            composeProject: 'shop',
            removedAt,
        },
    ]

    // Same compose project within 5 minutes -> excluded
    assert.equal(detectCleanupRegrets(removals, [vol], NOW).length, 0)

    // Still excluded on a later poll when createdAt proves it was recreated within 5 minutes of cleanup
    assert.equal(detectCleanupRegrets(removals, [vol], new Date(NOW.getTime() + 15 * MINUTE)).length, 0)

    // Same compose project recreated AFTER 5 minutes -> IS a regret
    const laterVol = resource('volume', 'shop_cache', {
        composeProject: 'shop',
        createdAt: new Date(removedAt.getTime() + 10 * MINUTE).toISOString(),
    })
    const laterRegrets = detectCleanupRegrets(removals, [laterVol], new Date(removedAt.getTime() + 10 * MINUTE))
    assert.equal(laterRegrets.length, 1)

    // Different compose project within 5 minutes -> IS a regret
    const otherProjectVol = resource('volume', 'shop_cache', {
        composeProject: 'other',
        createdAt: new Date(removedAt.getTime() + 2 * MINUTE).toISOString(),
    })
    const otherRegrets = detectCleanupRegrets(removals, [otherProjectVol], new Date(removedAt.getTime() + 2 * MINUTE))
    assert.equal(otherRegrets.length, 1)
})

test('3x untick triggers pin suggestion, excludes dismissed and already protected entries', () => {
    const img = resource('image', 'api:latest', { repository: 'api', tag: 'latest', pullable: true })
    const choices = [
        {
            id: '11111111-1111-4111-8111-111111111111',
            kind: 'item',
            value: img.id,
            label: 'api:latest',
            untickCount: 3,
            dismissed: false,
            lastUntickedAt: NOW,
        },
        {
            id: '22222222-2222-4222-8222-222222222222',
            kind: 'item',
            value: 'docker/local/_/image/two:1',
            label: 'two:1',
            untickCount: 2,
            dismissed: false,
            lastUntickedAt: NOW,
        },
        {
            id: '33333333-3333-4333-8333-333333333333',
            kind: 'item',
            value: 'docker/local/_/image/dismissed:1',
            label: 'dismissed:1',
            untickCount: 5,
            dismissed: true,
            lastUntickedAt: NOW,
        },
    ]

    const active = filterActiveSuggestions(choices, [], [img])
    assert.equal(active.length, 1)
    assert.equal(active[0].id, '11111111-1111-4111-8111-111111111111')
    assert.equal(active[0].untickCount, 3)

    // Already protected by repository pattern -> hidden from suggestions
    const afterPin = filterActiveSuggestions(
        choices,
        [{ id: '99999999-9999-4999-8999-999999999999', kind: 'imageRepository', value: 'api' }],
        [img],
    )
    assert.equal(afterPin.length, 0)
})

test('CleanupStore scopes choice reads, unticks, and dismissals by account and node', async () => {
    const calls = []
    const db = {
        query: async (sql, params) => {
            calls.push({ sql, params })
            if (sql.includes('INSERT INTO monitor_cleanup_choice')) {
                return {
                    rows: [
                        {
                            id: '11111111-1111-4111-8111-111111111111',
                            kind: params[2],
                            value: params[3],
                            label: params[4],
                            untick_count: 3,
                            dismissed: false,
                            last_unticked_at: NOW,
                        },
                    ],
                }
            }
            if (sql.startsWith('DELETE FROM monitor_cleanup_choice')) return { rowCount: 0 }
            if (sql.startsWith('UPDATE monitor_cleanup_choice')) return { rowCount: 1 }
            return {
                rows: [
                    {
                        id: '11111111-1111-4111-8111-111111111111',
                        kind: 'item',
                        value: 'docker/local/_/image/api:1',
                        label: 'api:1',
                        untick_count: 3,
                        dismissed: false,
                        last_unticked_at: NOW,
                    },
                ],
            }
        },
    }
    const store = new CleanupStore(undefined)
    const recorded = await store.recordUntick(
        db,
        'user-a',
        'node-1',
        { kind: 'item', value: 'docker/local/_/image/api:1', label: 'api:1' },
        NOW,
    )
    assert.equal(recorded.untickCount, 3)
    const list = await store.choices(db, 'user-a', 'node-1')
    assert.equal(list.length, 1)
    assert.equal(await store.dismissSuggestion(db, 'user-a', 'node-1', recorded.id), true)
    assert.ok(calls.every((call) => call.params[0] === 'user-a' && call.params[1] === 'node-1'))
})
