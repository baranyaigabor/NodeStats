import assert from 'node:assert/strict'
import test from 'node:test'
import {
    CleanupApprovalInputSchema,
    CleanupArgsSchema,
    CleanupDryRunInputSchema,
    CleanupInventoryPayloadSchema,
    CleanupItemIdSchema,
    CleanupOutcomeSchema,
    cleanupBlockedReason,
    cleanupItemLabel,
    cleanupKindOfId,
    cleanupStatusFromTotals,
    retryableCleanupItems,
    summarizeCleanupItems,
} from '@fullstack-starter/shared'

const IMAGE = 'docker/local/-/image/nginx:1.27'
const VOLUME = 'docker/local/-/volume/data_cache'
const JOB = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

const item = (status, extra = {}) => ({ status, reclaimedBytes: null, retryable: false, attempts: 1, ...extra })

test('item ids are inventory handles of five segments and never paths', () => {
    assert.equal(CleanupItemIdSchema.safeParse(IMAGE).success, true)
    assert.equal(cleanupKindOfId(VOLUME), 'volume')
    for (const hostile of [
        '/var/log/journal',
        '../../etc/passwd',
        'docker/local/-/image/../../etc',
        'docker/local/-/file/etc',
        'host/local/-/image/nginx',
        'docker/local/image/nginx',
        'docker/local/-/image/a\nb',
        '',
    ]) {
        assert.equal(CleanupItemIdSchema.safeParse(hostile).success, false, hostile)
    }
    assert.equal(cleanupKindOfId('/etc/shadow'), null)
})

test('a dry run selects items one by one with the instance the user saw', () => {
    const valid = { items: [{ id: IMAGE, instance: 'sha256:abc' }] }
    assert.equal(CleanupDryRunInputSchema.safeParse(valid).success, true)
    assert.equal(CleanupDryRunInputSchema.safeParse({ items: [] }).success, false)
    assert.equal(CleanupDryRunInputSchema.safeParse({ ...valid, all: true }).success, false)
    assert.equal(CleanupDryRunInputSchema.safeParse({ items: [valid.items[0], valid.items[0]] }).success, false)
    assert.equal(CleanupDryRunInputSchema.safeParse({ items: [{ id: IMAGE }] }).success, false)
    const tooMany = Array.from({ length: 65 }, (_, index) => ({
        id: `docker/local/-/image/image-${index}`,
        instance: 'x',
    }))
    assert.equal(CleanupDryRunInputSchema.safeParse({ items: tooMany }).success, false)
})

test('the approval refers to a dry run and carries no items of its own', () => {
    assert.equal(CleanupApprovalInputSchema.safeParse({ dryRunId: JOB }).success, true)
    assert.equal(CleanupApprovalInputSchema.safeParse({ dryRunId: JOB, items: [] }).success, false)
    assert.equal(CleanupApprovalInputSchema.safeParse({}).success, false)
})

test('system logs and read-only kinds cannot be selected', () => {
    const base = { inUse: false, executable: true }
    assert.equal(cleanupBlockedReason({ ...base, kind: 'image' }), null)
    assert.match(cleanupBlockedReason({ ...base, kind: 'volume', inUse: true }), /in use/)
    assert.match(cleanupBlockedReason({ ...base, kind: 'systemLog', executable: false, inUse: true }), /provider/)
    assert.match(cleanupBlockedReason({ ...base, kind: 'finishedPod', executable: false }), /read-only/)
})

test('the agent section parses, drops a malformed resource and rejects an oversize list', () => {
    const section = {
        version: 1,
        engines: { docker: 'available', kubernetes: 'unavailable' },
        systemLog: 'unsupported',
        complete: true,
        summary: [{ kind: 'image', count: 1, inUseCount: 0, reclaimableBytes: 5000 }],
        resources: [
            {
                id: IMAGE,
                kind: 'image',
                engine: 'docker',
                name: 'nginx:1.27',
                instance: 'sha256:abc',
                estimatedBytes: 5000,
                inUse: false,
                executable: true,
            },
        ],
    }
    assert.equal(CleanupInventoryPayloadSchema.safeParse(section).success, true)
    const mixed = CleanupInventoryPayloadSchema.parse({
        ...section,
        resources: [{ ...section.resources[0], id: '/tmp/x' }, section.resources[0]],
    })
    assert.deepEqual(
        mixed.resources.map((resource) => resource.id),
        [IMAGE],
    )
    const oversize = Array.from({ length: 301 }, () => section.resources[0])
    assert.equal(CleanupInventoryPayloadSchema.safeParse({ ...section, resources: oversize }).success, false)
})

test('the inventory the agent really sends parses: placeholders, image names with slashes and the journal', () => {
    const section = {
        version: 1,
        engines: { docker: 'available', kubernetes: 'denied' },
        systemLog: 'available',
        complete: false,
        summary: [
            { kind: 'image', count: 2, inUseCount: 1, reclaimableBytes: 1_200_000_000 },
            { kind: 'systemLog', count: 1, inUseCount: 1, reclaimableBytes: 0 },
        ],
        resources: [
            {
                id: 'docker/local/_/image/registry.example.com_team_app:1.4',
                kind: 'image',
                engine: 'docker',
                name: 'registry.example.com/team/app:1.4',
                instance: 'sha256:0f3a9c',
                estimatedBytes: 1_200_000_000,
                inUse: false,
                executable: true,
            },
            {
                id: 'docker/local/_/buildCache/k3l9x0',
                kind: 'buildCache',
                engine: 'docker',
                name: 'regular',
                instance: 'k3l9x0',
                inUse: false,
                executable: true,
            },
            {
                id: 'system/local/_/systemLog/journald',
                kind: 'systemLog',
                engine: 'system',
                name: 'journald',
                instance: 'journald',
                estimatedBytes: 4_187_593_113,
                inUse: true,
                executable: false,
            },
        ],
    }
    const parsed = CleanupInventoryPayloadSchema.parse(section)
    assert.equal(parsed.resources.length, 3)
    assert.equal(parsed.resources[1].estimatedBytes, undefined)
    assert.equal(parsed.complete, false)
})

test('item results read as the words of the wizard', () => {
    assert.equal(cleanupItemLabel('removed', null), 'done')
    assert.equal(cleanupItemLabel('skippedInUse', null), 'skipped: in use')
    assert.equal(cleanupItemLabel('failed', 'volume is busy'), 'failed: volume is busy')
    assert.equal(cleanupItemLabel('failed', null), 'failed: no reason reported')
    assert.equal(cleanupItemLabel('wouldRemove', null), 'would remove')
})

test('the command arguments are exactly what the agent reads and nothing else', () => {
    const entry = { id: IMAGE, kind: 'image', name: 'nginx:1.27', instance: 'sha256:abc' }
    assert.equal(CleanupArgsSchema.safeParse({ dryRun: true, items: [entry] }).success, true)
    assert.equal(CleanupArgsSchema.safeParse({ dryRun: true, items: [] }).success, false)
    assert.equal(CleanupArgsSchema.safeParse({ dryRun: true, jobId: JOB, items: [entry] }).success, false)
    assert.equal(CleanupArgsSchema.safeParse({ dryRun: false, items: [{ ...entry, attempts: 0 }] }).success, false)
    assert.equal(CleanupArgsSchema.safeParse({ dryRun: false, items: [{ ...entry, path: '/var' }] }).success, false)
    assert.equal(CleanupArgsSchema.safeParse({ items: [entry] }).success, false)
})

test('the outcome fills missing counters with safe defaults', () => {
    const outcome = CleanupOutcomeSchema.parse({
        dryRun: false,
        results: [{ id: IMAGE, status: 'failed', message: 'busy' }],
    })
    assert.equal(outcome.results[0].attempts, 1)
    assert.equal(outcome.results[0].retryable, false)
    assert.equal(
        CleanupOutcomeSchema.safeParse({ dryRun: false, results: [{ id: IMAGE, status: 'pending' }] }).success,
        false,
    )
})

test('the job status follows the items: succeeded, partial, failed, cancelled', () => {
    const status = (...items) => cleanupStatusFromTotals(summarizeCleanupItems(items))
    assert.equal(status(item('removed', { reclaimedBytes: 10 }), item('skippedInUse')), 'succeeded')
    assert.equal(status(item('removed'), item('failed')), 'partial')
    assert.equal(status(item('skippedInUse'), item('failed')), 'partial')
    assert.equal(status(item('failed'), item('failed')), 'failed')
    assert.equal(status(item('cancelled'), item('cancelled')), 'cancelled')
    assert.equal(status(item('wouldRemove')), 'succeeded')
    assert.equal(status(item('removed'), item('pending')), 'partial')
})

test('only items that failed in a retryable way and have attempts left are retried', () => {
    const items = [
        item('failed', { retryable: true, attempts: 1, id: 'a' }),
        item('failed', { retryable: true, attempts: 3, id: 'b' }),
        item('failed', { retryable: false, attempts: 1, id: 'c' }),
        item('removed', { retryable: true, attempts: 1, id: 'd' }),
    ]
    assert.deepEqual(
        retryableCleanupItems(items).map(({ id }) => id),
        ['a'],
    )
})

test('totals add up only the bytes of removed items', () => {
    const totals = summarizeCleanupItems([
        item('removed', { reclaimedBytes: 100 }),
        item('wouldRemove', { reclaimedBytes: 999 }),
        item('removed', { reclaimedBytes: 50 }),
        item('failed'),
    ])
    assert.equal(totals.reclaimedBytes, 150)
    assert.equal(totals.reclaimedUnmeasured, 0)
    assert.equal(totals.removed, 2)
    assert.equal(totals.failed, 1)
})

test('a removed item without a figure is counted as not measured, so the sum is a lower bound', () => {
    const totals = summarizeCleanupItems([
        item('removed', { reclaimedBytes: 100 }),
        item('removed', { reclaimedBytes: null }),
        item('removed', { reclaimedBytes: 0 }),
        item('wouldRemove'),
    ])
    assert.equal(totals.reclaimedBytes, 100)
    assert.equal(totals.reclaimedUnmeasured, 1)
})
