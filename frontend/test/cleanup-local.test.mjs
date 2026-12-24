import assert from 'node:assert/strict'
import test from 'node:test'
import { assessCleanupInventory } from '@fullstack-starter/shared'
import { loadTsModule } from './ts-graph.mjs'

const monitorDir = new URL('../src/components/monitor/', import.meta.url)

const serverCalls = []
const serverReplies = {
    '/nodes/server-1/cleanup/inventory': {
        state: 'unknown',
        revision: null,
        collectedAt: null,
        receivedAt: null,
        complete: false,
        engines: null,
        systemLog: null,
        summary: [],
        resources: [],
    },
    '/nodes/server-1/cleanup/jobs': { jobs: [] },
}
const sectionReads = []
const desktop = { platform: undefined }

const serverFetch = {
    handler: async () => ({ ok: false, status: 500, json: async () => null }),
}

const replacements = {
    '@/lib/api/fetch': { apiFetch: (...args) => serverFetch.handler(...args) },
    '@/lib/api/url': { apiUrl: (path) => path },
    '../data': {
        monitor: async (path, method) => {
            serverCalls.push([method, path])
            return serverReplies[path]
        },
    },
    '@/lib/monitor/sections/section-local': {
        localSectionTransport: {
            read: async (nodeId, name) => {
                sectionReads.push([nodeId, name])
                return { name, freshness: 'unknown', partial: false }
            },
        },
    },
    '@/lib/native/desktop': { desktopPlatform: () => desktop.platform },
}

const local = loadTsModule(new URL('cleanup/cleanup-local.ts', monitorDir), replacements)
const client = loadTsModule(new URL('cleanup/cleanup-client.ts', monitorDir), replacements)
const gate = loadTsModule(new URL('cleanup/cleanup-gate.ts', monitorDir), replacements)

const NOW = Date.parse('2026-12-21T12:00:00.000Z')
const INSTANCE = 'sha256:0123456789abcdef'
const id = (kind, name) => `docker/local/-/${kind}/${name}`
const resource = (kind, name, overrides = {}) => ({
    id: id(kind, name),
    kind,
    engine: 'docker',
    name,
    instance: INSTANCE,
    estimatedBytes: 1000,
    inUse: false,
    executable: true,
    ...overrides,
})
const payload = (resources, overrides = {}) => ({
    version: 1,
    engines: { docker: 'available', kubernetes: 'unsupported' },
    systemLog: 'unsupported',
    complete: true,
    summary: [],
    resources,
    ...overrides,
})
const section = (resources, overrides = {}) => ({
    name: 'cleanupInventory',
    freshness: 'current',
    partial: false,
    collectedAt: new Date(NOW - 60_000).toISOString(),
    payload: payload(resources),
    ...overrides,
})

const item = (name, status, overrides = {}) => ({
    id: id('image', name),
    kind: 'image',
    name,
    instance: INSTANCE,
    status,
    attempts: 1,
    retryable: false,
    estimatedBytes: 1000,
    reclaimedBytes: null,
    reclaimedExact: false,
    message: null,
    ...overrides,
})
const JOB = (digit) => `${digit}`.repeat(8) + '-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const record = (digit, mode, status, items, overrides = {}) => ({
    id: JOB(digit),
    mode,
    status,
    dryRunId: null,
    approvedJobId: null,
    failure: null,
    items,
    canApprove: false,
    approvableUntil: null,
    createdAt: new Date(NOW).toISOString(),
    startedAt: new Date(NOW).toISOString(),
    finishedAt: new Date(NOW).toISOString(),
    ...overrides,
})

const DAY_MS = 86_400_000
const ago = (ms) => new Date(NOW - ms).toISOString()

test('the local inventory attaches the assessment of the shared rules and refuses a protected object', () => {
    const rollback = resource('image', 'app:rollback', {
        facts: { repository: 'app', tag: 'rollback', pullable: false, createdAt: ago(30 * DAY_MS) },
    })
    const kept = resource('image', 'app:keep', {
        facts: { repository: 'app', tag: 'keep', pullable: true, keep: true, createdAt: ago(60 * DAY_MS) },
    })
    const cache = resource('buildCache', 'cache', {
        facts: { createdAt: ago(50 * DAY_MS), lastUsedAt: ago(41 * DAY_MS), usageCount: 3 },
    })
    const resources = [rollback, kept, cache]
    const view = local.localInventoryView(section(resources), NOW)
    const byName = Object.fromEntries(view.resources.map((item) => [item.name, item]))
    assert.equal(byName['app:rollback'].assessment.level, 'high')
    assert.equal(byName['app:rollback'].assessment.recommended, false)
    assert.equal(byName['app:keep'].selectable, false)
    assert.equal(byName['app:keep'].blockedReason, 'Protected by the label nodestats.cleanup=keep')
    assert.equal(byName['app:keep'].assessment.level, 'protected')
    assert.equal(byName.cache.assessment.level, 'safe')
    assert.equal(byName.cache.assessment.recommended, true)
    assert.equal(byName.cache.assessment.reasons[0].text, 'Not used by a build in 41 days')

    const direct = assessCleanupInventory({ resources }, { now: NOW })
    for (const item of view.resources) {
        assert.deepEqual(item.assessment, direct.get(item.id), `${item.id} is assessed as the server does`)
    }
})

test('a version 1 collector gives every object medium with no evidence, and a stale one recommends nothing', () => {
    const view = local.localInventoryView(section([resource('buildCache', 'old'), resource('image', 'app:1')]), NOW)
    for (const item of view.resources) {
        assert.equal(item.assessment.level, 'medium', item.id)
        assert.equal(item.assessment.reasons[0].code, 'noEvidence', item.id)
        assert.equal(item.assessment.recommended, false, item.id)
    }
    const stale = local.localInventoryView(
        section(
            [resource('buildCache', 'old', { facts: { createdAt: ago(50 * DAY_MS), lastUsedAt: ago(41 * DAY_MS) } })],
            { freshness: 'stale' },
        ),
        NOW,
    )
    assert.equal(stale.resources[0].assessment.level, 'safe')
    assert.equal(stale.resources[0].assessment.recommended, false)
    assert.equal(stale.resources[0].selectable, false)
})

test('the local inventory is built from the collector section the way the server builds it', () => {
    const view = local.localInventoryView(
        section([
            resource('image', 'a'),
            resource('image', 'busy', { inUse: true }),
            resource('unusedClaim', 'claim', { executable: false }),
            resource('systemLog', 'journald', { executable: false }),
        ]),
        NOW,
    )
    assert.equal(view.state, 'available')
    assert.equal(view.complete, true)
    assert.deepEqual(
        view.resources.map(({ name, selectable, blockedReason }) => [name, selectable, blockedReason]),
        [
            ['a', true, null],
            ['busy', false, 'The object is in use'],
            ['claim', false, 'This kind of object is listed read-only'],
            ['journald', false, 'System logs are rotated by their provider, not removed here'],
        ],
    )
    assert.equal(view.collectedAt, new Date(NOW - 60_000).toISOString())
})

test('a collector that never reported, and a payload that does not parse, give an unknown inventory', () => {
    for (const reported of [
        undefined,
        { name: 'cleanupInventory', freshness: 'unknown', partial: false },
        section([], { payload: { version: 'one' } }),
        section([], { freshness: 'denied', payload: undefined }),
    ]) {
        const view = local.localInventoryView(reported, NOW)
        assert.equal(view.state, 'unknown')
        assert.deepEqual(view.resources, [])
    }
})

test('a stale or old inventory is listed but nothing in it can be selected', () => {
    const resources = [resource('image', 'a')]
    const stale = local.localInventoryView(section(resources, { freshness: 'stale' }), NOW)
    assert.equal(stale.state, 'stale')
    const old = local.localInventoryView(
        section(resources, { collectedAt: new Date(NOW - 2 * 3_600_000).toISOString() }),
        NOW,
    )
    assert.equal(old.state, 'stale')
    for (const view of [stale, old]) {
        assert.deepEqual(
            view.resources.map(({ selectable, blockedReason }) => [selectable, blockedReason]),
            [[false, 'The inventory is stale']],
        )
    }
})

test('the revision changes with the set of objects and their use, not with their sizes', () => {
    const revision = (resources) => local.localInventoryView(section(resources), NOW).revision
    const base = revision([resource('image', 'a'), resource('image', 'b')])
    assert.equal(revision([resource('image', 'b'), resource('image', 'a', { estimatedBytes: 5 })]), base)
    assert.notEqual(revision([resource('image', 'a'), resource('image', 'b', { inUse: true })]), base)
    assert.notEqual(revision([resource('image', 'a')]), base)
})

test('a job record of the desktop shell becomes a job with labels, totals and a retry only where one makes sense', () => {
    const executed = local.localJobOf(
        record('1', 'execute', 'partial', [
            item('a', 'removed', { reclaimedBytes: 900, reclaimedExact: true }),
            item('b', 'failed', { retryable: true, message: 'docker refused' }),
        ]),
        false,
    )
    assert.equal(executed.nodeId, local.LOCAL_CLEANUP_NODE_ID)
    assert.deepEqual(
        executed.items.map(({ label }) => label),
        ['done', 'failed: docker refused'],
    )
    assert.equal(executed.totals.removed, 1)
    assert.equal(executed.totals.failed, 1)
    assert.equal(executed.totals.reclaimedBytes, 900)
    assert.equal(executed.canRetry, true)
    assert.equal(local.localJobOf(record('1', 'execute', 'partial', executed.items), true).canRetry, false)
    const dryRun = local.localJobOf(record('2', 'dryRun', 'succeeded', [item('a', 'wouldRemove')]), false)
    assert.equal(dryRun.canRetry, false)
    assert.equal(dryRun.totals.wouldRemove, 1)
})

function platform(overrides = {}) {
    const calls = []
    const jobs = []
    return {
        calls,
        jobs,
        localCleanupJobs: async () => jobs,
        localCleanupDryRun: async (items) => {
            calls.push(['dryRun', items])
            return { status: 'job', job: record('3', 'dryRun', 'succeeded', [item('a', 'wouldRemove')]) }
        },
        localCleanupExecute: async (dryRunId, items) => {
            calls.push(['execute', dryRunId, items])
            return {
                status: 'job',
                job: record('4', 'execute', 'succeeded', [item('a', 'removed', { reclaimedBytes: 5 })], { dryRunId }),
            }
        },
        ...overrides,
    }
}

const transportOf = (desktopPlatform, reads = []) =>
    local.createLocalCleanupTransport({
        platform: desktopPlatform,
        readInventory: async () => {
            reads.push('inventory')
            return section([resource('image', 'a')])
        },
        now: () => NOW,
    })

test('the local flow selects, dry runs, approves and lists the jobs through the desktop shell', async () => {
    const shell = platform()
    const transport = transportOf(shell)
    const view = await transport.readInventory()
    assert.equal(view.state, 'available')

    const dryRun = await transport.startDryRun({
        items: [{ id: id('image', 'a'), instance: INSTANCE, name: 'ignored' }],
    })
    assert.equal(dryRun.mode, 'dryRun')
    assert.deepEqual(shell.calls[0], ['dryRun', [{ id: id('image', 'a'), instance: INSTANCE }]])

    shell.jobs.push(
        record('3', 'dryRun', 'succeeded', [item('a', 'wouldRemove'), item('b', 'skippedInUse')], { canApprove: true }),
    )
    const executed = await transport.approve({ dryRunId: JOB('3') })
    assert.equal(executed.mode, 'execute')
    assert.deepEqual(shell.calls[1], ['execute', JOB('3'), [{ id: id('image', 'a'), instance: INSTANCE }]])
    assert.deepEqual(
        (await transport.readJobs()).map(({ id: jobId }) => jobId),
        [JOB('3')],
    )
})

test('a selection that moved is reported as a change and an unknown dry run cannot be approved', async () => {
    const changes = [{ id: id('image', 'a'), change: 'inUse' }]
    const shell = platform({
        localCleanupDryRun: async () => ({ status: 'changed', message: 'Some selected objects changed.', changes }),
    })
    const transport = transportOf(shell)
    await assert.rejects(
        transport.startDryRun({ items: [{ id: id('image', 'a'), instance: INSTANCE }] }),
        (error) => error.name === 'InventoryChangedError' && error.changes === changes,
    )
    await assert.rejects(transport.approve({ dryRunId: JOB('9') }), /no longer kept/)
    assert.equal(shell.calls.length, 0)
})

test('a retry dry runs only the failed items that are worth another attempt, so nothing is removed unapproved', async () => {
    const shell = platform()
    shell.jobs.push(
        record('5', 'execute', 'partial', [
            item('a', 'removed'),
            item('b', 'failed', { retryable: true }),
            item('c', 'failed', { retryable: false }),
        ]),
    )
    const transport = transportOf(shell)
    const job = await transport.retry(JOB('5'))
    assert.equal(job.mode, 'dryRun')
    assert.deepEqual(shell.calls, [['dryRun', [{ id: id('image', 'b'), instance: INSTANCE }]]])
    shell.jobs.push(record('6', 'execute', 'succeeded', [item('a', 'removed')]))
    await assert.rejects(transport.retry(JOB('6')), /Nothing in this job can be retried/)
})

test('a desktop shell without the local cleanup says it has to be updated', async () => {
    for (const shell of [undefined, {}]) {
        const transport = transportOf(shell)
        for (const action of [
            () => transport.readInventory(),
            () => transport.readJobs(),
            () => transport.startDryRun({ items: [] }),
            () => transport.approve({ dryRunId: JOB('1') }),
        ]) {
            await assert.rejects(action(), /cannot clean up this machine/)
        }
    }
})

test('the local machine is cleaned through the desktop shell, a server node through the server', async () => {
    const shell = platform()
    desktop.platform = shell
    shell.jobs.push(record('7', 'dryRun', 'succeeded', [item('a', 'wouldRemove')]))
    try {
        const localJobs = await client.cleanupTransportFor('this-machine', true).readJobs()
        assert.deepEqual(
            localJobs.map(({ id: jobId }) => jobId),
            [JOB('7')],
        )
        assert.equal(serverCalls.length, 0)
        await client.cleanupTransportFor('this-machine', true).readInventory()
        assert.deepEqual(sectionReads, [[local.LOCAL_CLEANUP_NODE_ID, 'cleanupInventory']])

        assert.deepEqual(await client.cleanupTransportFor('server-1', false).readJobs(), [])
        await client.cleanupTransportFor('server-1', false).readInventory()
        assert.deepEqual(serverCalls, [
            ['GET', '/nodes/server-1/cleanup/jobs'],
            ['GET', '/nodes/server-1/cleanup/inventory'],
        ])
    } finally {
        desktop.platform = undefined
    }
})

test('the local controls follow the capability view the collector reported and are not blocked by a missing control channel', () => {
    const view = (cleanup, reasons = {}) => ({
        state: 'current',
        connected: false,
        readOnly: false,
        effective: { cleanup },
        reasons,
    })
    assert.deepEqual(gate.cleanupGate(true, undefined), { enabled: true, reason: null })
    assert.deepEqual(gate.cleanupGate(true, view(true)), { enabled: true, reason: null })
    assert.deepEqual(gate.cleanupGate(true, view(false, { cleanup: 'readOnly' })), {
        enabled: false,
        reason: 'The host is in read-only mode.',
    })
    assert.equal(gate.cleanupGate(false, undefined).enabled, false)
    assert.equal(gate.cleanupGate(false, view(true)).enabled, false, 'a server node needs the control channel')
})

test('local transport applies protections, throws ProtectedError, and forwards protection CRUD', async () => {
    const img = resource('image', 'api:latest', {
        facts: { repository: 'api', tag: 'latest', pullable: true, createdAt: ago(60 * DAY_MS) },
    })
    const rule = {
        id: '11111111-1111-4111-8111-111111111111',
        kind: 'imageRepository',
        value: 'api',
        label: 'api',
        createdAt: new Date(NOW).toISOString(),
    }
    const storedProtections = []
    const shell = platform({
        localCleanupProtections: async () => [...storedProtections],
        localCleanupAddProtection: async (input) => {
            const created = { ...rule, ...input }
            storedProtections.push(created)
            return created
        },
        localCleanupRemoveProtection: async (id) => {
            const index = storedProtections.findIndex((entry) => entry.id === id)
            if (index >= 0) storedProtections.splice(index, 1)
            return index >= 0
        },
        localCleanupDryRun: async () => ({
            status: 'protected',
            code: 'PROTECTED',
            message: 'One or more selected objects are protected and cannot be removed',
            protectedIds: [img.id],
            items: [
                {
                    id: img.id,
                    source: 'pattern',
                    reason: 'Protected by pattern: every image of api',
                    protectionId: rule.id,
                },
            ],
        }),
    })
    const transport = local.createLocalCleanupTransport({
        platform: shell,
        readInventory: async () => section([img]),
        now: () => NOW,
    })

    const added = await transport.addProtection({ kind: 'imageRepository', value: 'api', label: 'api' })
    assert.equal(added.id, rule.id)
    assert.equal((await transport.readProtections()).length, 1)
    const view = await transport.readInventory()
    assert.equal(view.resources[0].selectable, false)
    assert.equal(view.resources[0].assessment.level, 'protected')
    assert.equal(view.resources[0].blockedReason, 'Protected by pattern: every image of api')

    await assert.rejects(
        transport.startDryRun({ items: [{ id: img.id, instance: INSTANCE }] }),
        (error) =>
            error.name === 'ProtectedError' && error.protectedIds.length === 1 && error.items[0].source === 'pattern',
    )

    await transport.removeProtection(rule.id)
    assert.equal((await transport.readProtections()).length, 0)
    assert.equal((await transport.readInventory()).resources[0].selectable, true)
})

test('server cleanup transport maps 409 PROTECTED into ProtectedError', async () => {
    const imgId = id('image', 'api:latest')
    serverFetch.handler = async () => ({
        ok: false,
        status: 409,
        json: async () => ({
            code: 'PROTECTED',
            message: 'One or more selected objects are protected and cannot be removed',
            protectedIds: [imgId],
            items: [
                {
                    id: imgId,
                    source: 'pin',
                    reason: 'Pinned by user',
                    protectionId: '11111111-1111-4111-8111-111111111111',
                },
            ],
        }),
    })
    try {
        await assert.rejects(
            client.serverCleanupTransport('server-1').startDryRun({ items: [{ id: imgId, instance: INSTANCE }] }),
            (error) =>
                error.name === 'ProtectedError' && error.protectedIds[0] === imgId && error.items[0].source === 'pin',
        )
    } finally {
        serverFetch.handler = async () => ({ ok: false, status: 500, json: async () => null })
    }
})
