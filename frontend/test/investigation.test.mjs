import test from 'node:test'
import assert from 'node:assert/strict'
import {
    chartBuckets,
    sensorChannel,
    historyKeyBatches,
    comparableSensor,
    automaticPeerChannel,
    workloadHistorySensors,
} from '../src/components/monitor/investigation-data.ts'

test('workload batches fit local and paired history limits without dropping keys', () => {
    const keys = Array.from({ length: 80 }, (_, i) => 'workload.' + i)
    const batches = historyKeyBatches(keys)
    assert.deepEqual(
        batches.map((b) => b.length),
        [24, 24, 24, 8],
    )
    assert.deepEqual(batches.flat(), keys)
})
test('history rendering retains real zeros, bucket maxima, and observation gaps across a fixed time domain', () => {
    const point = (t, value, max = value) => ({ at: new Date(t).toISOString(), value, max, min: value })
    const { bins, gaps } = chartBuckets([point(10, 9, 13), point(20, 0), point(200, 2), point(350, 0)], 0, 320, 20, 8)
    assert.equal(bins.size, 2)
    assert.deepEqual(bins.get(0), { value: 0, peak: 13, t: 20, breakBefore: true })
    assert.equal(bins.get(5).breakBefore, true)
    assert.equal(gaps, 1)
    assert.equal(bins.has(4), false)
})
test('collector channels distinguish pressure semantics, I/O latency, error rates and energy estimates', () => {
    for (const [key, group, unit, label] of [
        ['memory.pressure', 'memory', '%', 'Linux memory pressure'],
        ['memory.pressure.level', 'memory', 'level', 'macOS pressure level'],
        ['storage.bsd.latency.read', 'storage', 'ms', 'Read latency'],
        ['network.en0.rx_errors', 'network', 'events/s', 'Receive errors'],
        ['power.rapl.pkg', 'power', 'Wh', 'Energy counter'],
        ['power.system.input.energy', 'power', 'Wh', 'Estimated session energy'],
        ['system.uptime', 'system', 's', 'Observed OS uptime'],
        ['workload.vm.ab.cpu.used', 'cpu', 'cores', 'CPU cores'],
        ['cpu.frequency.1', 'cpu', 'MHz', undefined],
        ['power.battery.voltage', 'power', 'V', undefined],
    ])
        assert.equal(sensorChannel({ key, group, unit }), label)
})

test('leaf history uses retained capacity percentages even when the current snapshot has no readings', () => {
    const item = { id: 'workload.docker.abc', name: 'web' }
    const expected = (suffix, unit) =>
        [
            ['cpu', unit],
            ['memory', unit],
        ].map(([group, unit]) => [item.id + '.' + group + '.' + suffix, unit, null])
    for (const share of ['host', 'allocated'])
        assert.deepEqual(
            workloadHistorySensors(item, false, share, []).map((m) => [m.key, m.unit, m.value]),
            expected(share, '%'),
        )
    const aggregate = workloadHistorySensors(item, true, 'host', [])
    assert.deepEqual(
        aggregate.map((m) => [m.key, m.unit]),
        [
            [item.id + '.cpu.used', 'cores'],
            [item.id + '.memory.used', 'B'],
        ],
    )
})
test('peer interface choices require explicit pairing and matching direction and unit', () => {
    const channel = (key, unit = 'B/s') => ({ key, unit, group: 'network' })
    const source = channel('network.eth0.rx'),
        peer = channel('network.en0.rx')
    assert.ok(comparableSensor(source, peer))
    assert.equal(comparableSensor(source, channel('network.en0.tx')), false)
    assert.equal(comparableSensor(source, channel('network.en0.rx', 'events/s')), false)
    assert.equal(automaticPeerChannel(source, [source, peer]), undefined)
    const total = channel('network.download')
    assert.equal(automaticPeerChannel(total, [peer, total]), total)
})
