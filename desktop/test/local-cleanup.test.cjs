/* eslint-disable @typescript-eslint/no-require-imports -- Node test for the Electron main process. */
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { PassThrough, Writable } = require('node:stream')
const { test } = require('node:test')
const {
    createLocalCleanup,
    approvalWindowMs,
    detectRegrets,
    extractRunningObservations,
} = require('../src/local-cleanup.cjs')
const { createLocalCollector } = require('../src/local-collector.cjs')
const { openLocalHistory } = require('../src/local-history.cjs')

const instance = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const resource = (name, overrides = {}) => ({
    id: `docker/local/-/image/${name}`,
    kind: 'image',
    engine: 'docker',
    name,
    instance,
    estimatedBytes: 1000,
    inUse: false,
    executable: true,
    ...overrides,
})
const refOf = ({ id, instance: seen }) => ({ id, instance: seen })

function fakeCollector({ resources = [resource('a'), resource('b')], answer, protections = [] } = {}) {
    const calls = []
    const saved = new Map()
    const savedProtections = new Map(protections.map((entry) => [entry.id, entry]))
    let release
    return {
        calls,
        saved,
        savedProtections,
        hold: () => new Promise((resolve) => (release = resolve)),
        release: () => release?.(),
        cleanupInventory: () => (resources ? { resources } : undefined),
        cleanup: async (dryRun, items) => {
            calls.push({ dryRun, items })
            if (answer) return answer(dryRun, items)
            return {
                status: 'succeeded',
                output: {
                    cleanup: {
                        dryRun,
                        results: items.map(({ id }) => ({
                            id,
                            status: dryRun ? 'wouldRemove' : 'removed',
                            attempts: 1,
                            retryable: false,
                            estimatedBytes: 1000,
                            ...(dryRun ? {} : { reclaimedBytes: 900 }),
                        })),
                    },
                },
            }
        },
        saveCleanupJob: (job) => saved.set(job.id, JSON.parse(JSON.stringify(job))),
        cleanupJobs: () => [...saved.values()].reverse(),
        cleanupProtections: () => [...savedProtections.values()].reverse(),
        saveCleanupProtection: (protection) => {
            for (const [id, entry] of savedProtections) {
                if (entry.kind === protection.kind && entry.value === protection.value) {
                    const updated = { ...entry, label: protection.label ?? entry.label }
                    savedProtections.set(id, updated)
                    return updated
                }
            }
            savedProtections.set(protection.id, protection)
            return protection
        },
        deleteCleanupProtection: (id) => savedProtections.delete(id),
    }
}

function setup(options = {}) {
    let clock = 1_800_000_000_000
    let counter = 0
    const collector = options.collector ?? fakeCollector()
    const dialogs = []
    const local = createLocalCleanup({
        collector,
        confirm: async (request) => {
            dialogs.push(request)
            return options.confirmed ?? true
        },
        now: () => clock,
        newId: () => `job-${++counter}`,
    })
    return { local, collector, dialogs, advance: (ms) => (clock += ms) }
}

test('a dry run resolves the selection against the inventory and removes nothing', async () => {
    const { local, collector } = setup()
    const answer = await local.dryRun([refOf(resource('a'))])
    assert.equal(answer.status, 'job')
    assert.equal(answer.job.mode, 'dryRun')
    assert.equal(answer.job.status, 'succeeded')
    assert.equal(answer.job.canApprove, true)
    assert.equal(answer.job.items[0].status, 'wouldRemove')
    assert.deepEqual(collector.calls, [
        { dryRun: true, items: [{ id: resource('a').id, kind: 'image', name: 'a', instance }] },
    ])
    assert.equal(collector.saved.size, 1, 'the dry run is kept in the history')
})

test('a selection that moved is answered with the changes and never reaches the collector', async () => {
    const { local, collector } = setup({
        collector: fakeCollector({
            resources: [
                resource('recreated', { instance: 'other' }),
                resource('used', { inUse: true }),
                resource('log', { kind: 'systemLog', executable: false }),
                resource('readonly', { executable: false }),
                resource('kept', { facts: { keep: true } }),
            ],
        }),
    })
    const refs = [
        { id: resource('gone').id, instance },
        { id: resource('recreated').id, instance },
        refOf(resource('used')),
        refOf(resource('log', { kind: 'systemLog' })),
        refOf(resource('readonly')),
    ]
    const answer = await local.dryRun(refs)
    assert.equal(answer.status, 'changed')
    assert.deepEqual(
        answer.changes.map(({ change }) => change),
        ['missing', 'recreated', 'inUse', 'notSelectable', 'notSelectable'],
    )
    const keptAnswer = await local.dryRun([refOf(resource('kept'))])
    assert.equal(keptAnswer.status, 'protected')
    assert.equal(keptAnswer.code, 'PROTECTED')
    assert.deepEqual(keptAnswer.protectedIds, [resource('kept').id])
    assert.equal(keptAnswer.items[0].source, 'label')
    assert.equal(collector.calls.length, 0)
})

test('a malformed selection is refused before anything is read', async () => {
    const { local, collector } = setup()
    for (const refs of [
        undefined,
        [],
        'a',
        [{ id: resource('a').id }],
        [{ ...refOf(resource('a')), kind: 'image' }],
        [refOf(resource('a')), refOf(resource('a'))],
        Array.from({ length: 65 }, (_, index) => ({ id: `docker/local/-/image/i${index}`, instance })),
    ]) {
        await assert.rejects(local.dryRun(refs), /Invalid cleanup selection/)
    }
    assert.equal(collector.calls.length, 0)
})

test('an inventory the collector has not reported yet cannot be selected from', async () => {
    const { local } = setup({ collector: fakeCollector({ resources: null }) })
    await assert.rejects(local.dryRun([refOf(resource('a'))]), /has not reported its cleanup inventory/)
})

test('an approval after a matching dry run removes the objects once the user confirmed in the native dialog', async () => {
    const { local, collector, dialogs } = setup()
    const dryRun = (await local.dryRun([refOf(resource('a')), refOf(resource('b'))])).job
    const answer = await local.execute(dryRun.id, [refOf(resource('b')), refOf(resource('a'))])

    assert.equal(answer.status, 'job')
    assert.equal(answer.job.mode, 'execute')
    assert.equal(answer.job.status, 'succeeded')
    assert.equal(answer.job.dryRunId, dryRun.id)
    assert.deepEqual(
        answer.job.items.map(({ status, reclaimedBytes }) => [status, reclaimedBytes]),
        [
            ['removed', 900],
            ['removed', 900],
        ],
    )
    assert.equal(collector.calls.at(-1).dryRun, false)
    assert.equal(dialogs.length, 1)
    assert.match(dialogs[0].message, /Remove 2 Docker objects/)
    assert.match(dialogs[0].detail, /• a \(image, about 1000 B\)/)
    assert.match(dialogs[0].detail, /about 2\.0 KB/)
    assert.equal(collector.saved.get(dryRun.id).approvedJobId, answer.job.id)
    const jobs = local.jobs()
    assert.equal(jobs.find(({ id }) => id === dryRun.id).canApprove, false, 'a dry run is approved only once')
})

test('a declined confirmation removes nothing and keeps the dry run approvable', async () => {
    const { local, collector, dialogs } = setup({ confirmed: false })
    const dryRun = (await local.dryRun([refOf(resource('a'))])).job
    await assert.rejects(local.execute(dryRun.id, [refOf(resource('a'))]), /not confirmed/)
    assert.equal(dialogs.length, 1)
    assert.equal(collector.calls.filter(({ dryRun: only }) => !only).length, 0)
    assert.equal(local.jobs().find(({ id }) => id === dryRun.id).canApprove, true)
})

const bothRefs = () => [refOf(resource('a')), refOf(resource('b'))]
const aId = resource('a').id
const bId = resource('b').id

/** Approves a dry run of `a` and `b` with the given risks and returns the text the native dialog showed. */
async function confirmedDetail(risks, options = {}) {
    const { local, dialogs, collector } = setup(options)
    const dryRun = (await local.dryRun(bothRefs())).job
    await local.execute(dryRun.id, bothRefs(), risks).catch(() => undefined)
    assert.equal(dialogs.length, 1)
    return { detail: dialogs[0].detail, dialogs, collector }
}

test('risks add warnings to the native confirmation and never change what is removed or confirmed', async () => {
    const { local, collector, dialogs } = setup()
    const dryRun = (await local.dryRun(bothRefs())).job
    const answer = await local.execute(
        dryRun.id,
        [refOf(resource('b')), refOf(resource('a'))],
        [
            {
                id: aId,
                level: 'high',
                reasons: ['Tag name marks a rollback point', 'Only used by stopped container x'],
            },
            { id: bId, level: 'medium', reasons: ['Previous version of the running build'] },
        ],
    )
    assert.equal(answer.job.status, 'succeeded')
    assert.deepEqual(
        collector.calls
            .at(-1)
            .items.map(({ id }) => id)
            .sort(),
        [aId, bId].sort(),
    )
    assert.equal(dialogs.length, 1)
    assert.match(dialogs[0].detail, /1 object is high risk\. Check them before you continue\./)
    assert.match(dialogs[0].detail, /• a \(image\): Tag name marks a rollback point; Only used by stopped container x/)
    assert.match(dialogs[0].detail, /1 object is medium risk \(about 1000 B\)/)
    assert.match(dialogs[0].detail, /Removed objects cannot be restored/)
})

test('reasons are read at most three at a time, a long one is dropped and control characters become spaces', async () => {
    const { detail: capped } = await confirmedDetail([
        { id: aId, level: 'high', reasons: ['first', 'second', 'third', 'FOURTH-REASON'] },
    ])
    assert.match(capped, /• a \(image\): first; second; third$/m)
    assert.doesNotMatch(capped, /FOURTH-REASON/)

    const { detail: cleaned } = await confirmedDetail([
        { id: aId, level: 'high', reasons: ['first', 'bad\u0007text', 'x'.repeat(201)] },
    ])
    assert.match(cleaned, /• a \(image\): first; bad text$/m)
    assert.doesNotMatch(cleaned, /x{201}/)
    assert.equal(cleaned.includes('\u0007'), false)
})

test('a reason of exactly 200 characters is kept', async () => {
    const reason = 'y'.repeat(200)
    const { detail } = await confirmedDetail([{ id: aId, level: 'high', reasons: [reason] }])
    assert.match(detail, new RegExp(`• a \\(image\\): ${reason}$`, 'm'))
})

test('risks that are absent or invalid give the same dialog as before', async () => {
    const plain = (await confirmedDetail(undefined)).detail
    const invalid = [
        null,
        'high',
        {},
        [],
        ['high'],
        [null, 42, 'a'],
        [{ id: 'docker/local/-/image/other', level: 'high', reasons: ['x'] }],
        [{ id: aId, level: 'critical', reasons: ['x'] }],
        [{ id: aId, level: 'high', reasons: 'x' }],
        [{ id: aId, reasons: ['x'] }],
    ]
    for (const risks of invalid) {
        assert.equal((await confirmedDetail(risks)).detail, plain, JSON.stringify(risks))
    }
})

test('safe and low risks add nothing to the dialog, and a duplicate id is read once', async () => {
    const plain = (await confirmedDetail(undefined)).detail
    assert.equal(
        (
            await confirmedDetail([
                { id: aId, level: 'safe', reasons: ['Comes back by itself'] },
                { id: bId, level: 'low', reasons: ['Can be pulled again'] },
            ])
        ).detail,
        plain,
    )
    const once = await confirmedDetail([
        { id: aId, level: 'medium', reasons: ['one'] },
        { id: aId, level: 'high', reasons: ['two'] },
    ])
    assert.match(once.detail, /1 object is medium risk/)
    assert.doesNotMatch(once.detail, /high risk/)
    assert.doesNotMatch(once.detail, /two/)
})

test('only the first 64 risk entries are read', async () => {
    const junk = Array.from({ length: 64 }, (_, index) => ({
        id: `docker/local/-/image/unknown${index}`,
        level: 'high',
        reasons: ['x'],
    }))
    const { detail } = await confirmedDetail([...junk, { id: aId, level: 'high', reasons: ['late reason'] }])
    assert.doesNotMatch(detail, /late reason/)
    assert.doesNotMatch(detail, /high risk/)
})

test('a declined confirmation with risks still removes nothing', async () => {
    const { local, collector } = setup({ confirmed: false })
    const dryRun = (await local.dryRun([refOf(resource('a'))])).job
    await assert.rejects(
        local.execute(dryRun.id, [refOf(resource('a'))], [{ id: aId, level: 'high', reasons: ['x'] }]),
        /not confirmed/,
    )
    assert.equal(collector.calls.filter(({ dryRun: only }) => !only).length, 0)
    assert.equal(local.jobs().find(({ id }) => id === dryRun.id).canApprove, true)
})

test('an execution that does not match the last dry run is refused without a dialog', async () => {
    const { local, collector, dialogs } = setup()
    const first = (await local.dryRun([refOf(resource('a'))])).job
    await assert.rejects(local.execute('unknown', [refOf(resource('a'))]), /can no longer be approved/)
    await assert.rejects(local.execute(first.id, [refOf(resource('b'))]), /does not match the dry run/)
    await assert.rejects(
        local.execute(first.id, [refOf(resource('a')), refOf(resource('b'))]),
        /does not match the dry run/,
    )
    await assert.rejects(local.execute(first.id, [{ id: resource('a').id, instance: 'other' }]), /does not match/)

    const second = (await local.dryRun([refOf(resource('b'))])).job
    await assert.rejects(local.execute(first.id, [refOf(resource('a'))]), /can no longer be approved/)
    assert.equal(local.jobs().find(({ id }) => id === first.id).canApprove, false)
    assert.equal(local.jobs().find(({ id }) => id === second.id).canApprove, true)
    assert.equal(dialogs.length, 0)
    assert.equal(collector.calls.filter(({ dryRun }) => !dryRun).length, 0)
})

test('the approval window is fifteen minutes', async () => {
    const { local, collector, advance, dialogs } = setup()
    assert.equal(approvalWindowMs, 15 * 60_000)
    const dryRun = (await local.dryRun([refOf(resource('a'))])).job
    advance(approvalWindowMs - 1)
    assert.equal(local.jobs().find(({ id }) => id === dryRun.id).canApprove, true)
    advance(1)
    assert.equal(local.jobs().find(({ id }) => id === dryRun.id).canApprove, false)
    await assert.rejects(local.execute(dryRun.id, [refOf(resource('a'))]), /older than 15 minutes/)
    assert.equal(dialogs.length, 0)
    assert.equal(collector.calls.filter(({ dryRun: only }) => !only).length, 0)
})

test('a dry run that would remove nothing cannot be approved', async () => {
    const { local } = setup({
        collector: fakeCollector({
            answer: (dryRun, items) => ({
                status: 'succeeded',
                output: {
                    cleanup: {
                        dryRun,
                        results: items.map(({ id }) => ({
                            id,
                            status: 'skippedInUse',
                            attempts: 1,
                            retryable: false,
                            message: 'it is used now',
                        })),
                    },
                },
            }),
        }),
    })
    const { job } = await local.dryRun([refOf(resource('a'))])
    assert.equal(job.status, 'succeeded')
    assert.equal(job.canApprove, false)
    assert.equal(job.approvableUntil, null)
    await assert.rejects(local.execute(job.id, [refOf(resource('a'))]), /can no longer be approved/)
})

test('a refusal of the collector becomes a failed job with its reason', async () => {
    const { local } = setup({
        collector: fakeCollector({
            answer: () => ({ status: 'denied', output: null, failure: { code: 'readOnly', message: 'read only' } }),
        }),
    })
    const { job } = await local.dryRun([refOf(resource('a'))])
    assert.equal(job.status, 'failed')
    assert.deepEqual(job.failure, { code: 'readOnly', message: 'read only' })
    assert.equal(job.items[0].status, 'pending')
    assert.equal(job.canApprove, false)
})

test('a collector that cannot be reached becomes a failed job, not a rejected request', async () => {
    const collector = fakeCollector()
    collector.cleanup = async () => {
        throw new Error('The local collector is not running.')
    }
    const { local } = setup({ collector })
    const { job } = await local.dryRun([refOf(resource('a'))])
    assert.equal(job.status, 'failed')
    assert.equal(job.failure.code, 'collectorUnavailable')
})

test('a partly failed execution is partial and keeps the item results', async () => {
    const collector = fakeCollector()
    const { local } = setup({ collector })
    const dryRun = (await local.dryRun([refOf(resource('a')), refOf(resource('b'))])).job
    collector.cleanup = async (_dryRun, items) => ({
        status: 'failed',
        failure: { code: 'cleanupFailed', message: 'failed: b' },
        output: {
            cleanup: {
                dryRun: false,
                results: [
                    { id: items[0].id, status: 'removed', attempts: 1, retryable: false, reclaimedBytes: 5 },
                    { id: items[1].id, status: 'failed', attempts: 1, retryable: true, message: 'docker refused' },
                ],
            },
        },
    })
    const { job } = await local.execute(dryRun.id, [refOf(resource('a')), refOf(resource('b'))])
    assert.equal(job.status, 'partial')
    assert.equal(job.failure.code, 'cleanupFailed')
    assert.equal(job.items[1].retryable, true)
})

test('only one job runs at a time and a running job is listed', async () => {
    const collector = fakeCollector()
    const gate = collector.hold()
    const original = collector.cleanup
    collector.cleanup = async (...args) => {
        await gate
        return original(...args)
    }
    const { local } = setup({ collector })
    const first = local.dryRun([refOf(resource('a'))])
    await assert.rejects(local.dryRun([refOf(resource('b'))]), /in progress/)
    await assert.rejects(local.execute('job-1', [refOf(resource('a'))]), /in progress/)
    const listed = local.jobs()
    assert.equal(listed[0].status, 'running')
    assert.equal(listed[0].finishedAt, null)
    collector.release()
    assert.equal((await first).job.status, 'succeeded')
    assert.equal(
        local.jobs().some(({ status }) => status === 'running'),
        false,
    )
})

function fakeSpawn() {
    const calls = []
    const spawnProcess = (executable, args) => {
        const child = new EventEmitter()
        child.writes = []
        child.killed = false
        child.stdout = new PassThrough()
        child.stdin = new Writable({
            write(chunk, _encoding, callback) {
                child.writes.push(JSON.parse(chunk.toString()))
                callback()
            },
        })
        child.kill = () => {
            child.killed = true
            child.stdout.end()
            setImmediate(() => child.emit('close', null, 'SIGTERM'))
            return true
        }
        calls.push({ executable, args, child })
        return child
    }
    return { calls, spawnProcess }
}

test('the local collector sends the cleanup over its command channel and allows one at a time', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodestats-local-cleanup-'))
    const { calls, spawnProcess } = fakeSpawn()
    const collector = createLocalCollector({
        executable: '/collector',
        stateDirectory: () => dir,
        forward: () => undefined,
        spawnProcess,
    })
    try {
        await assert.rejects(collector.cleanup(true, []), /not running/)
        collector.setEnabled(true)
        const { child } = calls[0]
        const section = { version: 1, resources: [resource('a')] }
        child.stdout.write(
            JSON.stringify({
                sample: { at: new Date().toISOString(), metrics: [] },
                cleanupInventory: section,
            }) + '\n',
        )
        await new Promise((resolve) => setTimeout(resolve, 25))
        assert.deepEqual(collector.cleanupInventory(), section)

        const items = [{ id: resource('a').id, kind: 'image', name: 'a', instance }]
        const pending = collector.cleanup(true, items)
        const command = child.writes.at(-1)
        assert.deepEqual(command, { type: 'cleanup', id: command.id, dryRun: true, items })
        await assert.rejects(collector.cleanup(true, items), /in progress/)
        child.stdout.write(JSON.stringify({ id: command.id, status: 'succeeded' }) + '\n')
        assert.equal((await pending).status, 'succeeded')
        const next = collector.cleanup(false, items)
        child.stdout.write(JSON.stringify({ id: child.writes.at(-1).id, status: 'denied' }) + '\n')
        assert.equal((await next).status, 'denied')
    } finally {
        collector.close()
        await new Promise((resolve) => setTimeout(resolve, 25))
        rmSync(dir, { recursive: true, force: true })
    }
})

test('the local history keeps at most fifty cleanup jobs, newest first, and replaces a job that changed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodestats-local-cleanup-history-'))
    const history = openLocalHistory(join(dir, 'local-history.sqlite'))
    try {
        for (let index = 0; index < 55; index++) {
            history.saveCleanupJob({
                id: `job-${index}`,
                createdAt: new Date(1_800_000_000_000 + index * 1000).toISOString(),
            })
        }
        const jobs = history.cleanupJobs()
        assert.equal(jobs.length, 50)
        assert.equal(jobs[0].id, 'job-54')
        assert.equal(jobs.at(-1).id, 'job-5')
        history.saveCleanupJob({
            id: 'job-10',
            createdAt: new Date(1_800_000_010_000).toISOString(),
            approvedJobId: 'x',
        })
        assert.equal(history.cleanupJobs().length, 50)
        assert.equal(history.cleanupJobs().find(({ id }) => id === 'job-10').approvedJobId, 'x')
    } finally {
        history.close()
        rmSync(dir, { recursive: true, force: true })
    }
})

test('local protections persist in sqlite, enforce PROTECTED on dry run and execute, and refuse invalid rules', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodestats-local-protections-'))
    const history = openLocalHistory(join(dir, 'local-history.sqlite'))
    try {
        const apiImage = resource('api:latest', {
            facts: { repository: 'api', tag: 'latest', pullable: true },
        })
        const shopVol = resource('shop_db', {
            id: 'docker/local/-/volume/shop_db',
            kind: 'volume',
            facts: { composeProject: 'shop' },
        })
        const plain = resource('scratch:1', {
            facts: { repository: 'scratch', tag: '1', pullable: true },
        })
        const collector = fakeCollector({ resources: [apiImage, shopVol, plain] })
        collector.cleanupProtections = () => history.cleanupProtections()
        collector.saveCleanupProtection = (entry) => history.saveCleanupProtection(entry)
        collector.deleteCleanupProtection = (id) => history.deleteCleanupProtection(id)

        const { local, dialogs } = setup({ collector })
        const repoPin = local.addProtection({ kind: 'imageRepository', value: 'api', label: 'Every image of api' })
        const volPin = local.addProtection({ kind: 'composeProjectVolume', value: 'shop' })
        const sameRepoPin = local.addProtection({ kind: 'imageRepository', value: 'api' })
        assert.equal(sameRepoPin.id, repoPin.id)
        assert.equal(sameRepoPin.label, 'Every image of api')
        assert.equal(local.protections().length, 2)

        assert.throws(() => local.addProtection({ kind: 'item', value: 'bad-id' }), /Invalid cleanup protection/)
        assert.throws(() => local.addProtection({ kind: 'unknown', value: 'api' }), /Invalid cleanup protection/)

        const dryRefused = await local.dryRun([refOf(apiImage), refOf(shopVol)])
        assert.equal(dryRefused.status, 'protected')
        assert.equal(dryRefused.code, 'PROTECTED')
        assert.deepEqual(dryRefused.protectedIds, [apiImage.id, shopVol.id])
        assert.equal(collector.calls.length, 0)

        // Dry run succeeds for unpinned object, then pinning BEFORE execute blocks removal without opening dialog
        const dryRun = (await local.dryRun([refOf(plain)])).job
        const itemPin = local.addProtection({ kind: 'item', value: plain.id, label: plain.name })
        const execRefused = await local.execute(dryRun.id, [refOf(plain)])
        assert.equal(execRefused.status, 'protected')
        assert.equal(execRefused.code, 'PROTECTED')
        assert.deepEqual(execRefused.protectedIds, [plain.id])
        assert.equal(dialogs.length, 0)
        assert.equal(collector.calls.filter(({ dryRun: only }) => !only).length, 0)

        // Unpinning immediately allows execution
        assert.equal(local.removeProtection(itemPin.id), true)
        assert.equal(local.removeProtection(volPin.id), true)
        assert.equal(local.removeProtection(repoPin.id), true)
        assert.equal(local.protections().length, 0)
        const executed = await local.execute(dryRun.id, [refOf(plain)])
        assert.equal(executed.status, 'job')
        assert.equal(executed.job.status, 'succeeded')
    } finally {
        history.close()
        rmSync(dir, { recursive: true, force: true })
    }
})

test('a pin added while the native confirmation dialog is open still blocks removal', async () => {
    const plain = resource('a')
    const collector = fakeCollector({ resources: [plain] })
    let local
    const confirm = async () => {
        local.addProtection({ kind: 'item', value: plain.id })
        return true
    }
    let counter = 0
    local = createLocalCleanup({
        collector,
        confirm,
        now: () => 1_800_000_000_000,
        newId: () => `pin-race-${++counter}`,
    })
    const dryRun = (await local.dryRun([refOf(plain)])).job
    const answer = await local.execute(dryRun.id, [refOf(plain)])
    assert.equal(answer.status, 'protected')
    assert.equal(answer.code, 'PROTECTED')
    assert.equal(collector.calls.filter(({ dryRun: only }) => !only).length, 0)
})

test('local history persists observations, regrets (48h window, 5m compose grace), and 3x untick suggestions in sqlite', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodestats-local-history-'))
    const history = openLocalHistory(join(dir, 'local-history.sqlite'))
    try {
        let clock = Date.parse('2026-12-24T12:00:00.000Z')
        const minute = 60_000
        const hour = 60 * minute
        const img = resource('rust:1-bookworm', {
            id: 'docker/local/_/image/rust:1-bookworm',
            kind: 'image',
            facts: { repository: 'rust', tag: '1-bookworm', pullable: true },
        })
        const composeVol = resource('shop_cache', {
            id: 'docker/local/_/volume/shop_cache',
            kind: 'volume',
            facts: { composeProject: 'shop', createdAt: new Date(clock).toISOString() },
        })
        const collector = fakeCollector({ resources: [img, composeVol] })
        collector.cleanupJobs = () => history.cleanupJobs()
        collector.saveCleanupJob = (job) => history.saveCleanupJob(job)
        collector.cleanupProtections = () => history.cleanupProtections()
        collector.saveCleanupProtection = (entry) => history.saveCleanupProtection(entry)
        collector.deleteCleanupProtection = (id) => history.deleteCleanupProtection(id)
        collector.cleanupObservations = () => history.cleanupObservations()
        collector.cleanupRegrets = () => history.cleanupRegrets()
        collector.cleanupChoices = () => history.cleanupChoices()
        collector.recordCleanupUntick = (choice) => history.recordCleanupUntick(choice)
        collector.dismissCleanupSuggestion = (id) => history.dismissCleanupSuggestion(id)

        let counter = 0
        const local = createLocalCleanup({
            collector,
            confirm: async () => true,
            now: () => clock,
            newId: () => `hist-${++counter}`,
        })

        // 1. Observations recorded and persisted
        const obs = extractRunningObservations(
            {
                resources: [{ ...img, inUse: true }],
                repositories: [{ name: 'postgres', runningTags: ['16-alpine'] }],
            },
            { containers: [{ name: 'api-1', image: 'api', tag: 'latest' }] },
            clock,
        )
        history.recordCleanupObservations(obs)
        const readObs = history.cleanupObservations()
        assert.equal(readObs.lastSeenRunning['image:rust:1-bookworm'], clock)
        assert.equal(readObs.lastSeenRunning['image:postgres:16-alpine'], clock)
        assert.equal(readObs.lastSeenRunning['container:api-1'], clock)
        assert.equal(readObs.historySince, clock)

        // 2. Execute cleanup removing both img and composeVol
        const dryRun = (await local.dryRun([refOf(img), refOf(composeVol)])).job
        const exec = (await local.execute(dryRun.id, [refOf(img), refOf(composeVol)])).job
        assert.equal(exec.status, 'succeeded')
        assert.equal(exec.items.find((item) => item.id === composeVol.id).composeProject, 'shop')

        // Compose volume recreated within 5 minutes -> NO regret; image re-pulled -> regret!
        const twoMinLater = clock + 2 * minute
        const recreatedVol = {
            ...composeVol,
            facts: { composeProject: 'shop', createdAt: new Date(twoMinLater).toISOString() },
        }
        const regrets = detectRegrets(history.cleanupJobs(), [img, recreatedVol], twoMinLater)
        assert.equal(regrets.length, 1)
        assert.equal(regrets[0].kind, 'image')
        assert.equal(regrets[0].pattern, 'rust:1-bookworm')
        history.recordCleanupRegrets(regrets)

        // Reappearing after 48h -> NO regret
        assert.equal(detectRegrets(history.cleanupJobs(), [img], clock + 49 * hour).length, 0)

        const localHistory = local.history()
        assert.equal(localHistory.regrets.length, 1)
        assert.equal(localHistory.regrets[0].pattern, 'rust:1-bookworm')
        assert.equal(localHistory.lastSeenRunning['image:rust:1-bookworm'], clock)

        // 3. Unticking 3 times triggers a pin suggestion; dismiss or pin clears it
        const r1 = local.recordUntick({ kind: 'item', value: img.id, label: img.name })
        const r2 = local.recordUntick({ kind: 'item', value: img.id, label: img.name })
        assert.equal(r1.suggested, false)
        assert.equal(r2.suggested, false)
        assert.equal(local.suggestions().length, 0)

        const r3 = local.recordUntick({ kind: 'item', value: img.id, label: img.name })
        assert.equal(r3.untickCount, 3)
        assert.equal(r3.suggested, true)
        const suggestions = local.suggestions()
        assert.equal(suggestions.length, 1)
        assert.equal(suggestions[0].label, img.name)

        // Dismiss hides the suggestion
        assert.equal(local.dismissSuggestion(r3.id), true)
        assert.equal(local.suggestions().length, 0)
    } finally {
        history.close()
        rmSync(dir, { recursive: true, force: true })
    }
})

test('local cleanup supports bundles, orders items by dependency, and enforces protections', async () => {
    const ctr = {
        id: 'docker/local/_/stoppedContainer/old-web',
        kind: 'stoppedContainer',
        engine: 'docker',
        name: 'old-web',
        instance,
        estimatedBytes: 100,
        inUse: false,
        executable: true,
    }
    const img = resource('old-web:dev', {
        inUse: true,
        facts: { usedBy: [ctr.id], usedByRunning: 0 },
    })
    const vol = {
        id: 'docker/local/_/volume/old-web_cache',
        kind: 'volume',
        engine: 'docker',
        name: 'old-web_cache',
        instance: 'old-web_cache',
        estimatedBytes: 500,
        inUse: true,
        executable: true,
        facts: { usedBy: [ctr.id], usedByRunning: 0 },
    }
    const cache = {
        id: 'docker/local/_/buildCache/cache1',
        kind: 'buildCache',
        engine: 'docker',
        name: 'cache1',
        instance: 'cache1',
        estimatedBytes: 200,
        inUse: false,
        executable: true,
    }
    const collector = fakeCollector({ resources: [cache, vol, img, ctr] })
    const { local } = setup({ collector })

    // Selecting dependent image without its stopped container is rejected as inUse
    const partial = await local.dryRun([refOf(img)])
    assert.equal(partial.status, 'changed')
    assert.deepEqual(partial.changes, [{ id: img.id, change: 'inUse' }])

    // Full bundle + build cache runs in dependency order: container -> image -> volume -> buildCache
    const dry = await local.dryRun([refOf(cache), refOf(vol), refOf(img), refOf(ctr)])
    assert.equal(dry.status, 'job')
    assert.deepEqual(
        collector.calls.at(-1).items.map((entry) => entry.kind),
        ['stoppedContainer', 'image', 'volume', 'buildCache'],
    )
    const exec = await local.execute(dry.job.id, [refOf(vol), refOf(cache), refOf(ctr), refOf(img)])
    assert.equal(exec.status, 'job')
    assert.deepEqual(
        collector.calls.at(-1).items.map((entry) => entry.kind),
        ['stoppedContainer', 'image', 'volume', 'buildCache'],
    )

    // Pinning the stopped container blocks the bundle
    local.addProtection({ kind: 'item', value: ctr.id, label: ctr.name })
    const blocked = await local.dryRun([refOf(ctr), refOf(img)])
    assert.equal(blocked.status, 'protected')
    assert.equal(blocked.code, 'PROTECTED')
    assert.deepEqual(blocked.protectedIds, [ctr.id])
})
