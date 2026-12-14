import assert from 'node:assert/strict'
import test from 'node:test'
import { InventorySectionSchema, WorkloadInventorySectionSchema } from '@fullstack-starter/shared'
import { stepDrift } from '../dist/monitor/drift/drift-diff.js'
import {
    canonicalText,
    factKey,
    inventorySnapshot,
    isRemovable,
    parseFactKey,
    toFactMap,
    workloadSnapshot,
} from '../dist/monitor/drift/drift-facts.js'

const disk = (id, model = 'Samsung SSD 980', sizeBytes = 500_107_862_016) => ({ id, model, sizeBytes })

function host({ kernel = '6.1.0-18', ...overrides } = {}) {
    return InventorySectionSchema.parse({
        complete: true,
        os: { name: 'Debian', version: '12', kernel, architecture: 'x86_64' },
        cpu: { model: 'AMD EPYC 7302', logicalCount: 32, physicalCount: 16 },
        memory: { totalBytes: 68_719_476_736 },
        disks: [disk('S1'), disk('S2')],
        containerEngines: [{ name: 'docker', version: '26.1.0', source: 'server' }],
        ...overrides,
    })
}

function deployments(extra = {}) {
    return WorkloadInventorySectionSchema.parse({
        complete: true,
        deployments: [
            {
                cluster: 'prod',
                namespace: 'shop',
                name: 'api',
                containers: [{ name: 'api', image: 'registry.example/shop/api', tag: '1.4.0', digest: 'sha256:AAAA' }],
            },
        ],
        containers: [{ engine: 'docker', name: 'cache', image: 'redis', tag: '7' }],
        ...extra,
    })
}

const first = (section) => stepDrift(null, inventorySnapshot(section))
const next = (state, section) => stepDrift(state.baseline, inventorySnapshot(section))
const keys = (step) => step.changes.map((change) => `${change.change}:${change.key}`)

test('the first snapshot is the baseline and records no drift', () => {
    const step = first(host())
    assert.deepEqual(step.changes, [])
    assert.equal(step.baseline.complete, true)
    assert.ok(Object.keys(step.baseline.facts).length >= 8)
})

test('a reordered and duplicated snapshot records nothing', () => {
    const baseline = first(host())
    const shuffled = host({
        disks: [disk('S2'), disk('S1'), disk('S2'), disk('S1')],
        containerEngines: [{ name: 'docker', version: '26.1.0' }],
    })
    assert.deepEqual(next(baseline, shuffled).changes, [])
    assert.deepEqual(next(baseline, host()).changes, [])
})

test('a changed kernel, memory size and disk are recorded with the old and the new value', () => {
    const baseline = first(host())
    const step = next(
        baseline,
        host({
            kernel: '6.1.0-21',
            memory: { totalBytes: 137_438_953_472 },
            disks: [disk('S1', 'Samsung SSD 980', 1_000_204_886_016), disk('S2')],
        }),
    )
    assert.deepEqual(
        step.changes.map((change) => [change.key, change.oldValue, change.newValue]),
        [
            [factKey('disk', 'S1', 'device'), 'Samsung SSD 980 | 500107862016 B', 'Samsung SSD 980 | 1000204886016 B'],
            [factKey('kernel', null, 'version'), '6.1.0-18', '6.1.0-21'],
            [factKey('memory', null, 'physicalBytes'), '68719476736', '137438953472'],
        ],
    )
    assert.deepEqual(
        next(
            step,
            host({
                kernel: '6.1.0-21',
                memory: { totalBytes: 137_438_953_472 },
                disks: [disk('S1', 'Samsung SSD 980', 1_000_204_886_016), disk('S2')],
            }),
        ).changes,
        [],
    )
})

test('an added and a removed disk are recorded only against a complete state', () => {
    const baseline = first(host())
    const step = next(baseline, host({ disks: [disk('S2'), disk('S3')] }))
    assert.deepEqual(keys(step), [
        `removed:${factKey('disk', 'S1', 'device')}`,
        `added:${factKey('disk', 'S3', 'device')}`,
    ])
    assert.equal(step.baseline.facts[factKey('disk', 'S1', 'device')], undefined)
})

test('a partial snapshot marks no deletion and keeps what it does not mention', () => {
    const baseline = first(host())
    const partial = next(baseline, host({ complete: false, uncollected: ['disks'], disks: [disk('S2')] }))
    assert.deepEqual(partial.changes, [])
    assert.equal(partial.baseline.facts[factKey('disk', 'S1', 'device')], 'Samsung SSD 980 | 500107862016 B')
    const missingCollection = next(baseline, host({ complete: true, disks: undefined }))
    assert.deepEqual(missingCollection.changes, [])
})

test('an unexplained incomplete flag, a partial section and an uncollected collection each stop removals', () => {
    const baseline = first(host())
    for (const overrides of [
        { complete: false, disks: [] },
        { complete: undefined, disks: [] },
        { partial: true, disks: [] },
        { complete: false, uncollected: ['disks.id'], disks: [] },
        { complete: false, uncollected: ['disks'], disks: [] },
        { complete: false, uncollected: ['containerEngines.docker'], disks: [] },
        { disks: [null, disk('S2')] },
        { disks: [{ model: 'no identity' }] },
    ]) {
        assert.deepEqual(next(baseline, host(overrides)).changes, [], JSON.stringify(overrides))
    }
    assert.deepEqual(keys(next(baseline, host({ disks: [] }))), [
        `removed:${factKey('disk', 'S1', 'device')}`,
        `removed:${factKey('disk', 'S2', 'device')}`,
    ])
})

test('a field that could not be collected does not block the removal of a disk', () => {
    const baseline = first(host())
    const uncollectedScalar = host({ complete: false, uncollected: ['cpu.model', 'os.kernel'], disks: [disk('S2')] })
    assert.deepEqual(keys(next(baseline, uncollectedScalar)), [`removed:${factKey('disk', 'S1', 'device')}`])
    assert.equal(first(uncollectedScalar).baseline.complete, true)
})

test('a missing scalar is never read as a removal', () => {
    const baseline = first(host())
    const step = next(baseline, host({ cpu: undefined, os: { name: 'Debian', version: '12', architecture: 'x86_64' } }))
    assert.deepEqual(step.changes, [])
    assert.equal(step.baseline.facts[factKey('kernel', null, 'version')], '6.1.0-18')
})

test('additions before a complete baseline exists are absorbed, changes are not', () => {
    const partialFirst = first(host({ complete: false, disks: [disk('S1')], kernel: '6.1.0-18' }))
    assert.equal(partialFirst.baseline.complete, false)
    const completed = next(partialFirst, host({ disks: [disk('S1'), disk('S2')] }))
    assert.deepEqual(completed.changes, [])
    assert.equal(completed.baseline.complete, true)
    const later = next(completed, host({ disks: [disk('S1'), disk('S2'), disk('S3')] }))
    assert.deepEqual(keys(later), [`added:${factKey('disk', 'S3', 'device')}`])
    const changed = next(partialFirst, host({ complete: false, disks: [disk('S1')], kernel: '6.6.0' }))
    assert.deepEqual(keys(changed), [`changed:${factKey('kernel', null, 'version')}`])
})

test('a new scalar after the baseline is knowledge and not drift', () => {
    const baseline = first(host({ os: undefined }))
    const step = next(baseline, host())
    assert.deepEqual(step.changes, [])
    assert.equal(step.baseline.facts[factKey('os', null, 'name')], 'Debian')
})

test('text is canonicalized and a key with conflicting values keeps the smallest', () => {
    assert.equal(canonicalText('  Intel\u202e(R)\t Xeon\u00a0\n Gold  ', 64), 'Intel (R) Xeon Gold')
    const entries = [
        { category: 'cpu', subject: null, attribute: 'model', value: 'b' },
        { category: 'cpu', subject: null, attribute: 'model', value: 'a' },
    ]
    assert.deepEqual(toFactMap(entries).facts, toFactMap([...entries].reverse()).facts)
    assert.equal(toFactMap(entries).facts[factKey('cpu', null, 'model')], 'a')
})

test('fact keys round trip and only collection items are removable', () => {
    const key = factKey('kubernetes', 'prod/shop/api/api', 'image')
    assert.deepEqual(parseFactKey(key), { category: 'kubernetes', subject: 'prod/shop/api/api', attribute: 'image' })
    assert.equal(parseFactKey('nonsense'), null)
    assert.equal(isRemovable(key), true)
    assert.equal(isRemovable(factKey('kubernetes', 'prod/shop/api/api', 'digest')), false)
    assert.equal(isRemovable(factKey('kernel', null, 'version')), false)
})

test('more facts than a scope keeps cut the snapshot and make it incomplete', () => {
    const many = Array.from({ length: 1100 }, (_, index) => ({
        category: 'disk',
        subject: `d${index}`,
        attribute: 'device',
        value: 'x',
    }))
    const cut = toFactMap(many)
    assert.equal(cut.truncated, true)
    assert.equal(Object.keys(cut.facts).length, 1024)
    const crowded = deployments({
        deployments: Array.from({ length: 500 }, (_, index) => ({
            namespace: 'shop',
            name: `app-${index}`,
            containers: [
                { name: 'app', image: 'registry.example/app', tag: '1', digest: 'sha256:aa' },
                { name: 'sidecar', image: 'registry.example/sidecar', tag: '1', digest: 'sha256:bb' },
            ],
        })),
    })
    assert.equal(workloadSnapshot(crowded).complete, false)
})

test('a workload image tag and digest change is recorded with both values', () => {
    const baseline = stepDrift(null, workloadSnapshot(deployments()))
    assert.deepEqual(baseline.changes, [])
    assert.equal(
        baseline.baseline.facts[factKey('kubernetes', 'prod/shop/api/api', 'image')],
        'registry.example/shop/api:1.4.0',
    )
    assert.equal(baseline.baseline.facts[factKey('kubernetes', 'prod/shop/api/api', 'digest')], 'sha256:aaaa')
    const retagged = deployments({
        deployments: [
            {
                cluster: 'prod',
                namespace: 'shop',
                name: 'api',
                containers: [{ name: 'api', image: 'registry.example/shop/api', tag: '1.5.0', digest: 'sha256:bbbb' }],
            },
        ],
    })
    const step = stepDrift(baseline.baseline, workloadSnapshot(retagged))
    assert.deepEqual(keys(step), [
        `changed:${factKey('kubernetes', 'prod/shop/api/api', 'digest')}`,
        `changed:${factKey('kubernetes', 'prod/shop/api/api', 'image')}`,
    ])
    assert.deepEqual(step.changes[1].oldValue, 'registry.example/shop/api:1.4.0')
    assert.deepEqual(step.changes[1].newValue, 'registry.example/shop/api:1.5.0')
})

test('a same tag re-pushed with another digest is drift and an unknown digest is not', () => {
    const baseline = stepDrift(null, workloadSnapshot(deployments()))
    const repushed = deployments({
        deployments: [
            {
                cluster: 'prod',
                namespace: 'shop',
                name: 'api',
                containers: [{ name: 'api', image: 'registry.example/shop/api', tag: '1.4.0', digest: 'sha256:cccc' }],
            },
        ],
    })
    const step = stepDrift(baseline.baseline, workloadSnapshot(repushed))
    assert.deepEqual(keys(step), [`changed:${factKey('kubernetes', 'prod/shop/api/api', 'digest')}`])
    const unknown = deployments({
        deployments: [
            {
                cluster: 'prod',
                namespace: 'shop',
                name: 'api',
                containers: [{ name: 'api', image: 'registry.example/shop/api', tag: '1.4.0' }],
            },
        ],
    })
    const quiet = stepDrift(baseline.baseline, workloadSnapshot(unknown))
    assert.deepEqual(quiet.changes, [])
    assert.equal(quiet.baseline.facts[factKey('kubernetes', 'prod/shop/api/api', 'digest')], 'sha256:aaaa')
})

test('a partial workload inventory removes no deployment and a complete one removes the item with its digest', () => {
    const baseline = stepDrift(null, workloadSnapshot(deployments()))
    const partial = stepDrift(baseline.baseline, workloadSnapshot(deployments({ complete: false, deployments: [] })))
    assert.deepEqual(partial.changes, [])
    const gone = stepDrift(baseline.baseline, workloadSnapshot(deployments({ deployments: [] })))
    assert.deepEqual(keys(gone), [`removed:${factKey('kubernetes', 'prod/shop/api/api', 'image')}`])
    assert.equal(gone.baseline.facts[factKey('kubernetes', 'prod/shop/api/api', 'digest')], undefined)
    const absent = stepDrift(baseline.baseline, workloadSnapshot(deployments({ deployments: undefined })))
    assert.deepEqual(absent.changes, [])
})
