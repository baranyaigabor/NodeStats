import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
    chartPrometheusSnapshot,
    inspectedCsv,
    markGaps,
    saveBinary,
    timelineCsvTraces,
    tracesInWindow,
} from '../src/components/monitor/export-data.ts'
import { prometheusSnapshot } from '@fullstack-starter/shared'

test('CSV preserves real zeros, negative measurements, unit, quoting and gap rows', () => {
    const points = markGaps(
        [
            { t: 0, value: 0 },
            { t: 5000, value: -4 },
        ],
        1000,
    )
    const csv = inspectedCsv([{ source: '=private,"device"', key: 'a,b', unit: '°C', points }])
    assert.deepEqual(csv.trimEnd().split('\r\n'), [
        'timestamp,source,sensor,unit,value',
        '1970-01-01T00:00:00.000Z,"\'=private,""device""","a,b","°C",0',
        '1970-01-01T00:00:02.500Z,"\'=private,""device""","a,b","°C",',
        '1970-01-01T00:00:05.000Z,"\'=private,""device""","a,b","°C",-4',
    ])
})

test('Prometheus exports bounded known samples without private metadata or null placeholders', () => {
    const metric = (key, unit, value) => ({ key, unit, value, label: 'private host', scope: 'secret\\n' })
    const output = prometheusSnapshot(
        [
            metric('cpu.usage', '%', 0),
            metric('system.uptime', 's', null),
            metric('memory.used', 'wrong unit', 9),
            metric('workload.private.present', '', 1),
            metric('network.eth0.rx', 'B/s', 10),
            metric('gpu.0.usage', '%', 25),
            metric('network.deadbeef.rx_errors', 'events/s', 1.25),
            metric('network.12345678.rx_errors', 'events/s', 0),
        ],
        new Date(1000),
    )
    assert.equal(
        output,
        '# TYPE nodestats_cpu_utilization_percent gauge\nnodestats_cpu_utilization_percent 0 1000\n' +
            '# TYPE nodestats_gpu_device_utilization_percent gauge\nnodestats_gpu_device_utilization_percent{device="0"} 25 1000\n' +
            '# TYPE nodestats_interface_receive_errors_per_second gauge\nnodestats_interface_receive_errors_per_second{device="deadbeef"} 1.25 1000\n' +
            'nodestats_interface_receive_errors_per_second{device="12345678"} 0 1000\n',
    )
})

test('timeline CSV matches the plotted peak and synchronized tooltip series', () => {
    const traces = timelineCsvTraces(
        'node',
        { key: 'cpu', unit: '%' },
        [{ key: 'memory', unit: 'B' }],
        [
            { t: 1000, value: 0, peak: 8, values: { cpu: 0, memory: 4096 } },
            { t: 2000, value: null, peak: null, values: {} },
            { t: 3000, value: 5, peak: 11, values: { cpu: 5 } },
        ],
        true,
    )
    const csv = inspectedCsv(traces)
    assert.match(csv, /sensor,unit,value,peak/)
    assert.match(csv, /"cpu","%",0,8/)
    assert.match(csv, /"cpu","%",5,11/)
    assert.match(csv, /"memory","B",4096,\r/)
    assert.equal(csv.match(/"memory","B",,\r/g).length, 2)
})

test('chart export crops plotted readings and preserves gaps and measured zeros', () => {
    const trace = {
        source: 'host',
        key: 'cpu',
        unit: '%',
        points: [
            { t: 1, value: 9 },
            { t: 2, value: 0 },
            { t: 3, value: null },
            { t: 4, value: 5 },
        ],
    }
    assert.deepEqual(tracesInWindow([trace], 2, 3), [{ ...trace, points: trace.points.slice(1, 3) }])
    assert.deepEqual(tracesInWindow([trace], 3, 3), [])
})

test('chart Prometheus snapshot uses latest finite values and escapes labels', () => {
    const trace = {
        source: 'host',
        key: 'cpu"channel',
        unit: '%',
        points: [
            { t: 3, value: 0 },
            { t: 1, value: 2 },
            { t: 4, value: null },
        ],
    }
    assert.equal(
        chartPrometheusSnapshot([trace]),
        '# TYPE nodestats_chart_value gauge\nnodestats_chart_value{series="cpu\\"channel",unit="%"} 0 3\n',
    )
    assert.equal(chartPrometheusSnapshot([]), '')
})

test('the desktop app saves a snapshot archive through its native dialog and reports a cancelled dialog', async () => {
    const saved = []
    const downloads = []
    let answer = true
    globalThis.window = {
        nodeStatsDesktop: {
            saveSnapshotArchive: async (name, data) => {
                saved.push({ name, data })
                return answer
            },
        },
    }
    globalThis.document = { createElement: () => ({ click: () => downloads.push('click') }) }
    try {
        const data = new Uint8Array([0x50, 0x4b, 0x03, 0x04])
        assert.equal(await saveBinary('nodestats-snapshot-20261214T123045Z.zip', 'application/zip', data), true)
        answer = false
        assert.equal(await saveBinary('nodestats-snapshot-20261214T123045Z.zip', 'application/zip', data), false)
        assert.deepEqual(
            saved.map(({ name }) => name),
            ['nodestats-snapshot-20261214T123045Z.zip', 'nodestats-snapshot-20261214T123045Z.zip'],
        )
        assert.equal(saved[0].data, data)
        assert.deepEqual(downloads, [])
    } finally {
        delete globalThis.window
        delete globalThis.document
    }
})

test('the web app still downloads the archive in the browser', async () => {
    const clicks = []
    const revoked = []
    globalThis.window = { setTimeout: (callback) => callback() }
    globalThis.document = {
        createElement: () => {
            const link = { click: () => clicks.push({ href: link.href, download: link.download }) }
            return link
        },
    }
    const original = { create: URL.createObjectURL, revoke: URL.revokeObjectURL }
    URL.createObjectURL = () => 'blob:fixture'
    URL.revokeObjectURL = (url) => revoked.push(url)
    try {
        assert.equal(await saveBinary('nodestats-snapshot-x.zip', 'application/zip', new Uint8Array([1])), true)
        assert.deepEqual(clicks, [{ href: 'blob:fixture', download: 'nodestats-snapshot-x.zip' }])
        assert.deepEqual(revoked, ['blob:fixture'])
    } finally {
        URL.createObjectURL = original.create
        URL.revokeObjectURL = original.revoke
        delete globalThis.window
        delete globalThis.document
    }
})
