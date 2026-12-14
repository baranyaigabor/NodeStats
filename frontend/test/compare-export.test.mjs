import test from 'node:test'
import assert from 'node:assert/strict'
import { crc32 as nodeCrc32 } from 'node:zlib'
import { parseSnapshotManifest, SnapshotManifestSchema } from '@fullstack-starter/shared'
import { loadTsModule } from './ts-graph.mjs'
import {
    BOUNDS,
    NODE_A,
    NODE_B,
    point,
    readZip,
    series,
    WINDOW,
    WORKLOAD_A,
    nodeTarget,
    workloadTarget,
} from './compare-fixtures.mjs'

const dir = new URL('../src/components/monitor/compare/', import.meta.url)
const data = loadTsModule(new URL('compare-data.ts', dir))
const builder = loadTsModule(new URL('snapshot-builder.ts', dir))
const logs = loadTsModule(new URL('snapshot-logs.ts', dir))
const zip = loadTsModule(new URL('zip-writer.ts', dir))
const traces = loadTsModule(new URL('compare-series.ts', dir))

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const generatedAt = new Date('2026-12-14T12:30:45.123Z')
const zone = { name: 'Europe/Budapest', offsetMinutes: 60 }

test('the zip writer produces entries whose checksums and sizes match their content', () => {
    const files = [
        { path: 'manifest.json', data: encoder.encode('{"a":1}') },
        { path: 'metrics/01-árvíztűrő.csv', data: encoder.encode('timestamp,value\r\n') },
        { path: 'empty.txt', data: new Uint8Array() },
    ]
    const archive = zip.createZip(files, generatedAt)
    const entries = readZip(archive)
    assert.deepEqual(
        entries.map(({ name }) => name),
        files.map(({ path }) => path),
    )
    for (const [index, entry] of entries.entries()) {
        assert.equal(entry.size, files[index].data.length)
        assert.equal(entry.crc, nodeCrc32(files[index].data))
        assert.deepEqual([...entry.data], [...files[index].data])
    }
    assert.equal(zip.crc32(encoder.encode('123456789')), 0xcbf43926)
})

test('the zip writer refuses unsafe, duplicated and oversized entries', () => {
    const entry = (path) => ({ path, data: new Uint8Array() })
    for (const path of ['', '/abs.txt', '../escape.txt', 'a/../b.txt', 'a//b.txt', 'a\\b.txt', './x.txt'])
        assert.throws(() => zip.createZip([entry(path)], generatedAt), { name: 'ZipError' }, path)
    assert.throws(() => zip.createZip([entry('a.txt'), entry('a.txt')], generatedAt), { name: 'ZipError' })
    assert.throws(() => zip.createZip([entry('x'.repeat(256))], generatedAt), { name: 'ZipError' })
})

test('DOS timestamps are clamped into the representable years', () => {
    assert.deepEqual(zip.dosDateTime(new Date('2026-12-14T12:30:46Z')), {
        time: (12 << 11) | (30 << 5) | 23,
        date: ((2026 - 1980) << 9) | (12 << 5) | 14,
    })
    assert.equal(zip.dosDateTime(new Date('1970-01-01T00:00:00Z')).date >> 9, 0)
})

const nodeReadings = [
    { key: 'cpu.usage', label: 'CPU usage', unit: '%' },
    { key: 'memory.usage', label: 'Memory usage', unit: '%' },
    { key: 'memory.used', label: 'Memory used', unit: 'B' },
    { key: `${WORKLOAD_A}.cpu.used`, label: 'CPU in use', unit: 'cores' },
]

function fakeIo({ readings = nodeReadings, failNodes = new Set(), resolution = { node: 2, workload: 10 } } = {}) {
    const calls = { readings: [], history: [] }
    return {
        calls,
        io: {
            readings: async (nodeId) => {
                calls.readings.push(nodeId)
                return readings
            },
            history: async (nodeId, window, keys) => {
                calls.history.push({ nodeId, window, keys: [...keys] })
                if (failNodes.has(nodeId)) throw new Error('Node not found')
                const workloadOnly = keys.every((key) => key.startsWith('workload.'))
                const entries = Object.fromEntries(keys.map((key) => [key, [point(0, 1), point(60_000, 2)]]))
                return series(entries, { resolutionSeconds: workloadOnly ? resolution.workload : resolution.node })
            },
        },
    }
}

const signal = new AbortController().signal

test('only resolved targets are requested and node and workload keys travel in separate batches', async () => {
    const { io, calls } = fakeIo()
    const result = await data.loadCompare({
        targets: [nodeTarget(), workloadTarget()],
        channels: ['cpu', 'memory'],
        window: WINDOW,
        io,
        signal,
    })
    assert.deepEqual(calls.readings, [NODE_A])
    assert.deepEqual(
        calls.history.map(({ keys }) => keys),
        [
            ['cpu.usage', 'memory.usage', 'memory.used'],
            [`${WORKLOAD_A}.cpu.used`, `${WORKLOAD_A}.memory.used`],
        ],
    )
    assert.ok(calls.history.every(({ nodeId }) => nodeId === NODE_A))
    assert.deepEqual(
        result.traces.map(({ targetId, key, unit, resolutionSeconds }) => [
            targetId.slice(-6),
            key.replace(WORKLOAD_A, 'W'),
            unit,
            resolutionSeconds,
        ]),
        [
            ['000001', 'cpu.usage', '%', 2],
            ['000001', 'memory.usage', '%', 2],
            ['000001', 'memory.used', 'B', 2],
            ['000003', 'W.cpu.used', 'cores', 10],
            ['000003', 'W.memory.used', null, 10],
        ],
    )
})

test('keys a node does not report are listed as not reported instead of plotted as zero', async () => {
    const { io, calls } = fakeIo({ readings: [{ key: 'cpu.usage', label: 'CPU usage', unit: '%' }] })
    const result = await data.loadCompare({
        targets: [nodeTarget()],
        channels: ['cpu', 'network'],
        window: WINDOW,
        io,
        signal,
    })
    assert.deepEqual(calls.history[0].keys, ['cpu.usage'])
    assert.deepEqual(
        result.notices.map(({ kind, message }) => [kind, message]),
        [
            ['not-reported', 'web-1 does not report network.download.'],
            ['not-reported', 'web-1 does not report network.upload.'],
        ],
    )
    assert.equal(result.traces.length, 1)
})

test('without readings the unit is unknown and history is still requested', async () => {
    const io = fakeIo().io
    io.readings = async () => {
        throw new Error('offline')
    }
    const result = await data.loadCompare({ targets: [nodeTarget()], channels: ['cpu'], window: WINDOW, io, signal })
    assert.deepEqual(
        result.traces.map(({ unit, label }) => [unit, label]),
        [[null, 'cpu.usage']],
    )
})

test('a failing node produces a notice and does not hide the other node', async () => {
    const { io } = fakeIo({ failNodes: new Set([NODE_B]) })
    const result = await data.loadCompare({
        targets: [nodeTarget(NODE_A, 'web-1'), nodeTarget(NODE_B, 'nas')],
        channels: ['cpu'],
        window: WINDOW,
        io,
        signal,
    })
    assert.deepEqual(
        result.traces.map(({ nodeName }) => nodeName),
        ['web-1'],
    )
    assert.deepEqual(
        result.notices.map(({ kind, targetName }) => [kind, targetName]),
        [['failed', 'nas']],
    )
})

test('an aborted load rejects instead of reporting a failure', async () => {
    const controller = new AbortController()
    const { io } = fakeIo()
    io.history = async () => {
        controller.abort()
        throw new Error('aborted')
    }
    await assert.rejects(
        data.loadCompare({ targets: [nodeTarget()], channels: ['cpu'], window: WINDOW, io, signal: controller.signal }),
    )
})

test('log collection explains every missing excerpt and never reads logs the policy forbids', async () => {
    const requested = []
    const io = {
        actions: async (nodeId, workloadId) => {
            requested.push([nodeId, workloadId])
            if (workloadId.endsWith('b00000000001')) throw new Error('boom')
            if (workloadId.endsWith('b00000000002')) return { available: false, job: null }
            if (workloadId.endsWith('b00000000003')) return { available: true, job: null }
            return {
                available: true,
                job: { id: 'job', operation: 'logs', target: workloadId, status: 'done', logs: 'line one\nline two' },
            }
        },
    }
    const wl = (suffix) => workloadTarget(NODE_B, `workload.docker.b0000000000${suffix}`, `w${suffix}`, 'nas')
    const targets = [nodeTarget(), wl(1), wl(2), wl(3), wl(4), workloadTarget(NODE_A, WORKLOAD_A, 'denied')]
    const outcomes = await logs.collectLogs({
        targets,
        include: true,
        policy: (nodeId) => (nodeId === NODE_A ? false : undefined),
        io,
        signal,
    })
    assert.deepEqual(
        outcomes.map((outcome) => (outcome.status === 'included' ? 'included' : outcome.reason)),
        ['not-applicable', 'failed', 'host-unavailable', 'not-cached', 'included', 'policy'],
    )
    assert.equal(
        requested.some(([nodeId]) => nodeId === NODE_A),
        false,
    )
    const excluded = await logs.collectLogs({ targets: [wl(4)], include: false, policy: () => undefined, io, signal })
    assert.equal(excluded[0].reason, 'excluded')
    assert.equal(requested.length, 4)
})

const buildFixture = () => {
    const targets = [nodeTarget(NODE_A, '=web,"1"'), workloadTarget()]
    const gap = {
        from: new Date(BOUNDS.start + 180_000).toISOString(),
        to: new Date(BOUNDS.start + 1_200_000).toISOString(),
    }
    const cpu = traces.buildTrace({
        target: targets[0],
        key: 'cpu.usage',
        label: 'CPU usage',
        unit: '%',
        window: BOUNDS,
        series: series(
            { 'cpu.usage': [point(0, 10), point(60_000, 0), point(1_200_000, 55, { max: 70 })] },
            { gaps: { 'cpu.usage': [gap] }, resolutionSeconds: 5, tier: 'raw' },
        ),
    })
    const unknown = traces.buildTrace({
        target: targets[1],
        key: `${WORKLOAD_A}.cpu.used`,
        label: `${WORKLOAD_A}.cpu.used`,
        unit: null,
        window: BOUNDS,
        series: series({ [`${WORKLOAD_A}.cpu.used`]: [point(0, 0.5)] }, { resolutionSeconds: 600, tier: 'minute' }),
    })
    return {
        window: WINDOW,
        targets,
        traces: [cpu, unknown],
        logs: [
            { status: 'unavailable', targetId: targets[0].id, reason: 'not-applicable' },
            { status: 'included', targetId: targets[1].id, text: 'GET /health 200\n' },
        ],
        notices: [
            { kind: 'not-reported', targetId: targets[0].id, targetName: 'web', key: 'network.download', message: 'x' },
            {
                kind: 'failed',
                targetId: targets[1].id,
                targetName: 'shop',
                key: `${WORKLOAD_A}.memory.used`,
                message: 'y',
            },
        ],
        generatedAt,
        appVersion: '0.1.0',
        zone,
    }
}

test('a snapshot carries a valid versioned manifest with window, zone, resolution, units and log availability', () => {
    const snapshot = builder.buildSnapshot(buildFixture())
    const entries = readZip(snapshot.archive)
    assert.deepEqual(
        entries.map(({ name }) => name),
        [
            'manifest.json',
            'metrics/01-web-1.json',
            'metrics/01-web-1.csv',
            'metrics/02-shop-nginx.json',
            'metrics/02-shop-nginx.csv',
            'logs/02-shop-nginx.txt',
        ],
    )
    assert.equal(snapshot.filename, 'nodestats-snapshot-20261214T123045Z.zip')
    const manifest = parseSnapshotManifest(JSON.parse(decoder.decode(entries[0].data)))
    assert.equal(manifest.schemaVersion, 1)
    assert.equal(manifest.kind, 'nodestats.incident-snapshot')
    assert.equal(manifest.appVersion, '0.1.0')
    assert.equal(manifest.generatedAt, generatedAt.toISOString())
    assert.deepEqual(manifest.window, { ...WINDOW, timezone: 'Europe/Budapest', utcOffsetMinutes: 60 })
    assert.deepEqual(
        manifest.targets.map(({ id, kind, name }) => [id.slice(-6), kind, name]),
        [
            ['000001', 'node', '=web,"1"'],
            ['000003', 'workload', 'shop / nginx'],
        ],
    )
    assert.deepEqual(
        manifest.metrics.map(({ key, unit, resolutionSeconds, tier, points, gaps }) => [
            key.slice(-9),
            unit,
            resolutionSeconds,
            tier,
            points,
            gaps,
        ]),
        [
            ['cpu.usage', '%', 5, 'raw', 3, 1],
            ['.cpu.used', null, 600, 'minute', 1, 1],
        ],
    )
    assert.deepEqual(
        manifest.logs.map((log) => [log.status, log.status === 'included' ? log.file : log.reason]),
        [
            ['unavailable', 'not-applicable'],
            ['included', 'logs/02-shop-nginx.txt'],
        ],
    )
    assert.deepEqual(
        manifest.files.map(({ path, bytes }) => [path, bytes]),
        entries.slice(1).map(({ name, size }) => [name, size]),
    )
    assert.equal(decoder.decode(entries.at(-1).data), 'GET /health 200\n')
})

test('snapshot metric files keep gaps, zeros, unknown units and spreadsheet safe CSV quoting', () => {
    const entries = readZip(builder.buildSnapshot(buildFixture()).archive)
    const byName = Object.fromEntries(entries.map(({ name, data: bytes }) => [name, decoder.decode(bytes)]))
    const json = JSON.parse(byName['metrics/01-web-1.json'])
    assert.equal(json.series[0].gaps.length, 1)
    assert.equal(json.series[0].gapOrigin, 'server')
    assert.deepEqual(
        json.series[0].points.map(({ value }) => value),
        [10, 0, 55],
    )
    assert.equal(json.series[0].points[2].max, 70)

    const csv = byName['metrics/01-web-1.csv'].split('\r\n')
    assert.equal(csv[0], 'timestamp,source,sensor,unit,value,peak')
    assert.equal(csv.length, 1 + 3 + 1 + 1)
    const [, ...rows] = csv.filter(Boolean)
    assert.ok(
        rows.every((row) => row.includes('"\'=web,""1"""')),
        'formula prefix is neutralized and quotes are doubled',
    )
    assert.equal(rows.filter((row) => row.endsWith(',,')).length, 1, 'one empty value row marks the gap')
    assert.ok(
        rows.some((row) => row.endsWith(',0,0')),
        'a real zero is exported as zero',
    )
    assert.ok(
        rows.some((row) => row.endsWith(',55,70')),
        'the bucket peak is exported next to the value',
    )

    const workloadCsv = byName['metrics/02-shop-nginx.csv']
    assert.match(workloadCsv, /"web-1 \/ shop \/ nginx"/)
    assert.match(workloadCsv, /,"unknown",/)
    assert.equal(workloadCsv.split('\r\n')[0], 'timestamp,source,sensor,unit,value,peak')
})

test('a snapshot without any logs still lists why each log is missing', () => {
    const input = buildFixture()
    const snapshot = builder.buildSnapshot({
        ...input,
        logs: input.targets.map(({ id }) => ({ status: 'unavailable', targetId: id, reason: 'not-cached' })),
    })
    assert.deepEqual(
        snapshot.manifest.logs.map(({ status }) => status),
        ['unavailable', 'unavailable'],
    )
    assert.equal(
        snapshot.manifest.files.some(({ kind }) => kind === 'log'),
        false,
    )
})

test('an oversized snapshot is refused with an actionable message', () => {
    const input = buildFixture()
    const huge = { ...input.traces[0], points: Array.from({ length: 1 }, () => input.traces[0].points[0]) }
    const logsText = 'x'.repeat(builder.SNAPSHOT_BYTE_LIMIT + 1)
    assert.throws(
        () =>
            builder.buildSnapshot({
                ...input,
                traces: [huge],
                logs: [{ status: 'included', targetId: input.targets[1].id, text: logsText }],
            }),
        { message: builder.SNAPSHOT_TOO_LARGE_MESSAGE },
    )
})

test('file slugs are safe, bounded and never empty', () => {
    assert.equal(builder.fileSlug('Árvíztűrő tükörfúrógép'), 'arvizturo-tukorfurogep')
    assert.equal(builder.fileSlug('../../etc/passwd'), 'etc-passwd')
    assert.equal(builder.fileSlug('日本語'), 'item')
    assert.equal(builder.fileSlug('a'.repeat(100)).length, 48)
})

test('the manifest schema rejects unknown versions, unsafe paths and dangling references', () => {
    const valid = JSON.parse(JSON.stringify(builder.buildSnapshot(buildFixture()).manifest))
    assert.equal(SnapshotManifestSchema.safeParse(valid).success, true)
    const mutate = (change) => {
        const copy = structuredClone(valid)
        change(copy)
        return SnapshotManifestSchema.safeParse(copy).success
    }
    assert.equal(
        mutate((manifest) => (manifest.schemaVersion = 2)),
        false,
    )
    assert.equal(
        mutate((manifest) => (manifest.kind = 'other')),
        false,
    )
    assert.equal(
        mutate((manifest) => (manifest.window.to = manifest.window.from)),
        false,
    )
    assert.equal(
        mutate((manifest) => (manifest.files[0].path = '../outside.json')),
        false,
    )
    assert.equal(
        mutate((manifest) => (manifest.files[0].path = '/absolute.json')),
        false,
    )
    assert.equal(
        mutate((manifest) => (manifest.metrics[0].targetId = 'ghost')),
        false,
    )
    assert.equal(
        mutate((manifest) => (manifest.logs[1].file = 'logs/missing.txt')),
        false,
    )
    assert.equal(
        mutate((manifest) => manifest.files.push({ ...manifest.files[0] })),
        false,
    )
    assert.equal(
        mutate((manifest) => (manifest.metrics[0].unit = undefined)),
        false,
    )
    assert.equal(
        mutate((manifest) => (manifest.logs[0].reason = 'because')),
        false,
    )
    assert.equal(
        mutate((manifest) => (manifest.targets = [])),
        false,
    )
})
