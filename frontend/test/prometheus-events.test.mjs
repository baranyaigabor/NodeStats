import assert from 'node:assert/strict'
import test from 'node:test'
import { HostEventHistory, workspaceHostEventHistory } from '../src/components/monitor/host-events.ts'
import { linkedHostEvents, readPrometheusHostLinks } from '../src/components/monitor/prometheus-events.ts'

test('annotation links are scoped to the source, selected host, and range', () => {
    const links = [
        { source: 'managed', instance: 'edge-1', hostId: 'host-a', hostName: 'Edge One' },
        { source: 'direct:http://localhost:9090', instance: 'edge-1', hostId: 'host-b', hostName: 'Edge Two' },
    ]
    const read = (host) => [
        { at: 20, kind: 'workload', message: host },
        { at: 1, kind: 'gap', message: 'Outside the range' },
    ]
    assert.deepEqual(linkedHostEvents(links, 'managed', 'edge-1', read, { start: 10, end: 25 }), [
        { at: 20, label: 'Edge One · host-a', color: 'var(--primary)' },
    ])
    assert.deepEqual(linkedHostEvents(links, 'managed', 'edge-missing', read, { start: 10, end: 25 }), [])
    assert.deepEqual(readPrometheusHostLinks(JSON.stringify([...links, { source: 'managed', instance: '' }])), links)
})

test('observed host events survive navigation and are isolated by account', () => {
    const storage = new Map()
    const originalWindow = globalThis.window
    const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    globalThis.window = {}
    Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: {
            getItem: (key) => storage.get(key) ?? null,
            setItem: (key, value) => storage.set(key, value),
        },
    })
    try {
        const now = Date.now()
        const event = { id: 'one', at: now, kind: 'gap', message: 'Collector reconnected' }
        workspaceHostEventHistory('owner').record('host-a', event, event)
        const observer = new HostEventHistory('nodestats:host-events:user%3Aowner')
        assert.deepEqual(observer.read('host-a'), [event])
        assert.deepEqual(workspaceHostEventHistory('another-user').read('host-a'), [])
        assert.deepEqual(workspaceHostEventHistory().read('host-a'), [])
    } finally {
        if (originalWindow === undefined) delete globalThis.window
        else globalThis.window = originalWindow
        if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage)
        else delete globalThis.localStorage
    }
})
