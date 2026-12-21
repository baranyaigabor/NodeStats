import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTsModule } from './ts-graph.mjs'

const ping = loadTsModule(new URL('../src/components/monitor/paired-ping.ts', import.meta.url))

const reading = (key, value = 1) => ({ key, label: key, group: 'network', unit: 'ms', value, scope: 'x' })
const sample = [reading('network.download'), reading('network.ping', 12)]

test('the local view shows the ping of the paired node and hides it without one', () => {
    const local = [reading('network.download'), reading('cpu.usage')]
    const pairedPing = reading('network.ping', 20)
    assert.deepEqual(
        ping.readingsWithPing(local, true, pairedPing).map(({ key }) => key),
        ['network.download', 'cpu.usage', 'network.ping'],
    )
    assert.deepEqual(
        ping.readingsWithPing(local, true, undefined).map(({ key }) => key),
        ['network.download', 'cpu.usage'],
    )
    assert.deepEqual(
        ping.readingsWithPing([...local, reading('network.ping', 5)], true, undefined).map(({ key }) => key),
        ['network.download', 'cpu.usage'],
    )
    assert.equal(ping.readingsWithPing([...local, reading('network.ping', 5)], true, pairedPing).at(-1).value, 20)
})

test('a server view keeps its own ping and the paired ping is not mixed in', () => {
    assert.deepEqual(ping.readingsWithPing(sample, false, reading('network.ping', 99)), sample)
    assert.equal(ping.showsPing(false, false), true)
    assert.equal(ping.showsPing(true, true), true)
    assert.equal(ping.showsPing(true, false), false)
})

test('the ping is picked from the live readings of the paired node', () => {
    assert.equal(ping.pingOf(sample).value, 12)
    assert.equal(ping.pingOf([reading('network.download')]), undefined)
    assert.equal(ping.pingOf(undefined), undefined)
})
