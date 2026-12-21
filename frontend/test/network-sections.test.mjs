import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import * as shared from '@fullstack-starter/shared'

const example = (name) =>
    JSON.parse(readFileSync(new URL(`../../docs/spec/sections/examples/${name}.json`, import.meta.url), 'utf8'))

const sections = {
    listeners: shared.listenersSectionSchema,
    meshVpn: shared.meshVpnSectionSchema,
    authEvents: shared.authEventsSectionSchema,
    uptimeChecks: shared.uptimeChecksSectionSchema,
    inventory: shared.inventorySectionSchema,
}

test('every section captured from a real agent parses and keeps its fields', () => {
    for (const [name, schema] of Object.entries(sections)) {
        const payload = example(name)
        assert.deepEqual(schema.parse(payload), payload, name)
    }
})

test('the combined schema accepts a sample with every section or none of them', () => {
    const everything = Object.fromEntries(Object.keys(sections).map((name) => [name, example(name)]))
    assert.deepEqual(shared.networkSectionsSchema.parse(everything), everything)
    assert.deepEqual(shared.networkSectionsSchema.parse({}), {})
})

test('an old or partial payload with only metadata still parses, and unknown fields are dropped', () => {
    for (const schema of Object.values(sections)) {
        assert.deepEqual(schema.parse({}), {})
        assert.deepEqual(schema.parse({ tier: 'slow', status: 'unknown', futureField: 1 }), {
            tier: 'slow',
            status: 'unknown',
        })
    }
})

test('a WireGuard adapter, a denied journal and a partial inventory use the shared status words', () => {
    const adapter = {
        kind: 'wireguard',
        status: 'ok',
        interfaces: [{ name: 'wg0', peerCount: 1 }],
        total: 1,
        peers: [
            {
                peerId: '0f1e2d3c4b5a69788796a5b4',
                interface: 'wg0',
                path: 'unknown',
                handshake: 'fresh',
                lastHandshakeAt: '2026-01-01T00:00:00Z',
            },
        ],
    }
    assert.deepEqual(shared.meshVpnSectionSchema.parse({ adapters: [adapter] }), { adapters: [adapter] })
    const denied = {
        coverage: 'none',
        eventsStatus: 'denied',
        sourceStatus: { journal: 'denied', authlog: 'unsupported' },
        events: [],
    }
    assert.deepEqual(shared.authEventsSectionSchema.parse(denied), denied)
    const partial = { inventoryVersion: 1, complete: false, uncollected: ['cpu.model', 'disks'], containerEngines: [] }
    assert.deepEqual(shared.inventorySectionSchema.parse(partial), partial)
    for (const status of shared.SECTION_STATUSES) {
        assert.equal(shared.inventorySectionSchema.parse({ status }).status, status)
    }
    assert.equal(shared.inventorySectionSchema.parse({ status: 'maybe' }).status, 'unknown')
})

test('values outside the documented contract are rejected', () => {
    const bad = [
        [
            shared.listenersSectionSchema,
            { listeners: [{ protocol: 'tcp', family: 'ipv4', address: '0.0.0.0', port: 70000 }] },
        ],
        [
            shared.listenersSectionSchema,
            { listeners: [{ protocol: 'sctp', family: 'ipv4', address: '0.0.0.0', port: 1 }] },
        ],
        [shared.listenersSectionSchema, { partialReasons: ['gone'] }],
        [shared.meshVpnSectionSchema, { adapters: [{ kind: 'openvpn' }] }],
        [shared.meshVpnSectionSchema, { adapters: [{ kind: 'wireguard', peers: [{ peerId: 'not hex' }] }] }],
        [shared.authEventsSectionSchema, { coverage: 'syslog' }],
        [
            shared.authEventsSectionSchema,
            { events: [{ kind: 'loginFailure', service: 'sshd', bucketStart: 'yesterday', count: 1 }] },
        ],
        [shared.uptimeChecksSectionSchema, { checks: [{ name: 'a', state: 'flapping' }] }],
        [shared.uptimeChecksSectionSchema, { checks: [{ name: 'a', httpStatus: 42 }] }],
        [shared.inventorySectionSchema, { disks: [{ id: '/dev/sda' }] }],
        [shared.inventorySectionSchema, { cpu: { logicalCount: 0 } }],
    ]
    for (const [schema, payload] of bad) {
        assert.equal(schema.safeParse(payload).success, false, JSON.stringify(payload))
    }
})

test('the documented list bounds are enforced', () => {
    const limits = shared.NETWORK_SECTION_LIMITS
    const listener = { protocol: 'tcp', family: 'ipv4', address: '127.0.0.1', port: 1 }
    const within = Array.from({ length: limits.listeners }, () => listener)
    assert.equal(shared.listenersSectionSchema.safeParse({ listeners: within }).success, true)
    assert.equal(shared.listenersSectionSchema.safeParse({ listeners: [...within, listener] }).success, false)
    const checks = Array.from({ length: limits.uptimeChecks + 1 }, (_, index) => ({ name: `check ${index}` }))
    assert.equal(shared.uptimeChecksSectionSchema.safeParse({ checks }).success, false)
})

test('the optional uninspectable process count of the listeners is a non negative integer', () => {
    const parse = (value) => shared.listenersSectionSchema.safeParse({ uninspectableProcesses: value })
    assert.equal(parse(0).success, true)
    assert.equal(parse(7).success, true)
    assert.equal(shared.listenersSectionSchema.safeParse({}).success, true)
    assert.equal(parse(-1).success, false)
    assert.equal(parse(1.5).success, false)
})
