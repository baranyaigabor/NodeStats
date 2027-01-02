/* eslint-disable @typescript-eslint/no-require-imports -- Node test for the Electron main process. */
const assert = require('node:assert/strict')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { test } = require('node:test')
const { DatabaseSync } = require('node:sqlite')
const { openLocalHistory } = require('../src/local-history.cjs')

test('local history survives a restart and rolls older readings up without losing their peaks', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'nodestats-history-'))
    let reader
    t.after(() => {
        reader?.close()
        rmSync(dir, { recursive: true, force: true })
    })
    const path = join(dir, 'history.sqlite')
    const minute = 60_000
    const now = Math.floor(Date.now() / minute) * minute
    const old = now - 25 * 60 * minute
    const sample = (at, value) => ({
        at: new Date(at).toISOString(),
        metrics: [
            { key: 'cpu.usage', value },
            { key: 'gpu.usage', value: null },
        ],
    })

    const writer = openLocalHistory(path)
    writer.append(sample(old + 2000, 10))
    writer.append(sample(old + 4000, 11))
    const latest = sample(now - 2000, 30)
    writer.append(latest)
    writer.close()

    reader = openLocalHistory(path)
    assert.deepEqual(reader.latest(), latest)
    const { series } = reader.series(old, old + minute, ['cpu.usage', 'gpu.usage'], false)
    assert.deepEqual(series['cpu.usage'], [{ at: new Date(old).toISOString(), value: 10.5, min: 10, max: 11 }])
    assert.deepEqual(series['gpu.usage'], [])
    assert.equal(reader.series(now - minute, now, ['cpu.usage'], true).series['cpu.usage'][0].value, 30)
})

test('a failed snapshot write rolls back readings and leaves the workload slot available to retry', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'nodestats-history-'))
    const path = join(dir, 'history.sqlite')
    const history = openLocalHistory(path)
    const db = new DatabaseSync(path)
    t.after(() => {
        db.close()
        history.close()
        rmSync(dir, { recursive: true, force: true })
    })

    const at = Date.now()
    const key = 'workload.docker.abc.cpu.used'
    const sample = {
        at: new Date(at).toISOString(),
        metrics: [{ key, value: 1, scope: 'Docker runtime' }],
    }
    const readSeries = () => history.series(at - 10_000, at, [key], false).series[key]
    db.exec("CREATE TRIGGER reject_snapshot BEFORE INSERT ON latest BEGIN SELECT RAISE(ABORT, 'write failed'); END")
    assert.throws(() => history.append(sample), /write failed/)
    assert.equal(history.latest(), null)
    assert.deepEqual(readSeries(), [])

    db.exec('DROP TRIGGER reject_snapshot')
    history.append(sample)
    assert.deepEqual(history.latest(), sample)
    assert.deepEqual(
        readSeries().map(({ value }) => value),
        [1],
    )
})

test('CPU, memory and storage have independent history at workload cadence', () => {
    const reader = openLocalHistory(':memory:')
    try {
        const at = Math.floor(Date.now() / 10_000) * 10_000 - 20_000
        const docker = 'workload.docker.abc.cpu.used'
        const composeProject = 'workload.docker.proj1.memory.used'
        const service = 'workload.kubernetes.def.memory.used'
        const container = 'workload.docker.bca.cpu.used'
        const storageUsed = 'workload.docker.bca.storage.used'
        const storageCapacity = 'workload.docker.bca.storage.capacity'
        for (const offset of [0, 2000, 10000]) {
            reader.append({
                at: new Date(at + offset).toISOString(),
                metrics: [
                    { key: docker, scope: 'Docker runtime', value: offset },
                    { key: composeProject, scope: 'Docker Compose project', value: offset + 50 },
                    { key: service, scope: 'Kubernetes service', value: offset + 100 },
                    { key: container, scope: 'Workload', value: 1 },
                    { key: storageUsed, scope: 'Workload inventory', value: offset },
                    { key: storageCapacity, scope: 'Docker runtime', value: 20000 },
                ],
            })
        }
        const { series, resolutionSeconds } = reader.series(
            at,
            at + 20_000,
            [docker, composeProject, service, container, storageUsed, storageCapacity],
            true,
        )
        assert.equal(resolutionSeconds, 10)
        assert.deepEqual(
            series[docker].map(({ value }) => value),
            [0, 10000],
        )
        assert.deepEqual(
            series[composeProject].map(({ value }) => value),
            [50, 10050],
        )
        assert.deepEqual(
            series[service].map(({ value }) => value),
            [100, 10100],
        )
        assert.deepEqual(series[container], [])
        assert.deepEqual(
            series[storageUsed].map(({ value }) => value),
            [0, 10000],
        )
        assert.deepEqual(series[storageCapacity], [])
    } finally {
        reader.close()
    }
})

test('short local history windows resolve at 1s cadence while workloads remain at 10s', () => {
    const reader = openLocalHistory(':memory:')
    try {
        const end = Date.now()
        const start = end - 900_000
        const sampleStart = end - 5000
        for (const offset of [0, 1000, 2000]) {
            reader.append({
                at: new Date(sampleStart + offset).toISOString(),
                metrics: [
                    { key: 'cpu.usage', scope: 'host', value: 20 + offset / 1000 },
                    { key: 'workload.docker.abc.cpu.used', scope: 'Docker runtime', value: 1 },
                ],
            })
        }
        const host = reader.series(start, end, ['cpu.usage'], true)
        assert.equal(host.resolutionSeconds, 1)
        assert.deepEqual(
            host.series['cpu.usage'].map(({ value }) => value),
            [20, 21, 22],
        )

        const workload = reader.series(start, end, ['workload.docker.abc.cpu.used'], true)
        assert.equal(workload.resolutionSeconds, 10)
    } finally {
        reader.close()
    }
})

test('buffered latest sample and process_minutes batching flush on close and read', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'nodestats-history-batch-'))
    const path = join(dir, 'history.sqlite')
    let writer = openLocalHistory(path)
    let reader
    t.after(() => {
        writer?.close()
        reader?.close()
        rmSync(dir, { recursive: true, force: true })
    })

    const minute = 60_000
    const base = Math.floor(Date.now() / minute) * minute
    const s1 = { at: new Date(base + 1000).toISOString(), metrics: [{ key: 'cpu.usage', value: 10 }] }
    const s2 = { at: new Date(base + 2000).toISOString(), metrics: [{ key: 'cpu.usage', value: 20 }] }
    writer.append(s1)
    writer.append(s2)
    assert.deepEqual(writer.latest(), s2)

    writer.recordProcessSample(
        [{ pid: 100, name: 'node', cpuPercent: 12, memoryBytes: 5000, app: 'Node' }],
        base + 1000,
    )
    writer.recordProcessSample(
        [{ pid: 100, name: 'node', cpuPercent: 18, memoryBytes: 7000, app: 'Node' }],
        base + 2000,
    )
    const buckets = writer.processBuckets(base, base + minute)
    assert.equal(buckets.length, 1)
    assert.equal(buckets[0].sampleCount, 2)

    writer.close()
    writer = undefined

    reader = openLocalHistory(path)
    assert.deepEqual(reader.latest(), s2)
    const persistedBuckets = reader.processBuckets(base, base + minute)
    assert.equal(persistedBuckets.length, 1)
    assert.equal(persistedBuckets[0].sampleCount, 2)
})
