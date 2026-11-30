import { test } from 'node:test'
import assert from 'node:assert/strict'
import { inspectedCsv, markGaps } from '../src/components/monitor/export-data.ts'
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
