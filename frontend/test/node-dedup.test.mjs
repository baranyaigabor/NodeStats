import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import * as shared from '@fullstack-starter/shared'

function loadPanelData(dependencies) {
    const source = readFileSync(new URL('../src/components/desktop/panel-data.ts', import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    })
    const exports = {}
    vm.runInNewContext(outputText, {
        exports,
        require: (specifier) => {
            if (specifier in dependencies) return dependencies[specifier]
            throw new Error(`Unexpected dependency: ${specifier}`)
        },
    })
    return exports
}

test('sameMonitorHost normalizes OS, arch, and optional .local suffix while excluding localhost and workloads', () => {
    const { sameMonitorHost } = shared
    assert.equal(
        sameMonitorHost(
            { hostname: 'Gabors-MacBook-Pro.local', platform: 'macos', arch: 'aarch64' },
            { hostname: 'gabors-macbook-pro', platform: 'darwin', arch: 'arm64' },
        ),
        true,
    )
    assert.equal(
        sameMonitorHost(
            { hostname: 'workstation.', platform: 'win32', arch: 'x64' },
            { hostname: 'WORKSTATION', platform: 'windows', arch: 'x86_64' },
        ),
        true,
    )
    assert.equal(
        sameMonitorHost(
            { hostname: 'localhost', platform: 'macos', arch: 'aarch64' },
            { hostname: 'localhost.localdomain', platform: 'macos', arch: 'aarch64' },
        ),
        false,
    )
    assert.equal(
        sameMonitorHost(
            { hostname: 'localhost', platform: 'linux', arch: 'x86_64' },
            { hostname: 'localhost', platform: 'linux', arch: 'x86_64' },
        ),
        false,
    )
    assert.equal(
        sameMonitorHost(
            { hostname: 'app.localhost', platform: 'linux', arch: 'x86_64' },
            { hostname: 'app.localhost', platform: 'linux', arch: 'x86_64' },
        ),
        false,
    )
    assert.equal(
        sameMonitorHost(
            { hostname: 'macbook.local', platform: 'macos', arch: 'aarch64', workload: 'docker' },
            { hostname: 'macbook.local', platform: 'macos', arch: 'aarch64' },
        ),
        false,
    )
})

test('deduplicateMonitorNodes keeps preferred or most recently seen node per host and keeps distinct hosts and workloads', () => {
    const { deduplicateMonitorNodes } = shared
    const staleDup = {
        id: 'dup-1',
        name: 'MacBook',
        hostname: 'Gabors-MacBook-Pro.local',
        platform: 'macos',
        arch: 'aarch64',
        lastSeen: '2026-11-24T13:12:44.000Z',
        position: 0,
    }
    const liveKeeper = {
        id: 'live-1',
        name: 'Gabors-MacBook-Pro.local',
        hostname: 'gabors-macbook-pro.local',
        platform: 'macos',
        arch: 'aarch64',
        lastSeen: '2026-11-27T00:00:00.000Z',
        position: 2,
    }
    const linuxServer = {
        id: 'srv-1',
        name: 'Build Box',
        hostname: 'build-box',
        platform: 'linux',
        arch: 'x86_64',
        lastSeen: '2026-11-26T23:00:00.000Z',
        position: 1,
    }
    const container = {
        id: 'ctr-1',
        name: 'web',
        hostname: 'Gabors-MacBook-Pro.local',
        platform: 'linux',
        workload: 'docker',
        lastSeen: '2026-11-26T23:00:00.000Z',
        position: 3,
    }

    assert.deepEqual(
        deduplicateMonitorNodes([staleDup, linuxServer, liveKeeper, container]).map((n) => n.id),
        ['srv-1', 'live-1', 'ctr-1'],
    )
    assert.deepEqual(
        deduplicateMonitorNodes([staleDup, linuxServer, liveKeeper], 'dup-1').map((n) => n.id),
        ['dup-1', 'srv-1'],
    )
})

test('readPanelNodes deduplicates nodes, excludes all local matches, and prioritizes This machine first by default', async () => {
    const serverTree = [
        {
            id: 'old-mac-1',
            name: 'Gabors-MacBook-Pro.local',
            hostname: 'Gabors-MacBook-Pro.local',
            platform: 'macos',
            arch: 'aarch64',
            lastSeen: '2026-11-24T11:29:35.000Z',
            position: 0,
            utilization: { cpu: 1, gpu: 1, memory: 1 },
        },
        {
            id: 'old-mac-2',
            name: 'MacBook',
            hostname: 'Gabors-MacBook-Pro.local',
            platform: 'macos',
            arch: 'aarch64',
            lastSeen: '2026-11-24T13:12:44.000Z',
            position: 1,
            utilization: { cpu: 2, gpu: 2, memory: 2 },
        },
        {
            id: 'active-mac',
            name: 'Gabors-MacBook-Pro.local',
            hostname: 'Gabors-MacBook-Pro.local',
            platform: 'macos',
            arch: 'aarch64',
            lastSeen: new Date().toISOString(),
            sampleAt: new Date().toISOString(),
            position: 2,
            utilization: { cpu: 15, gpu: 5, memory: 70 },
        },
        {
            id: 'linux-prod',
            name: 'prod-eu-1',
            hostname: 'prod-eu-1',
            platform: 'linux',
            arch: 'x86_64',
            lastSeen: new Date().toISOString(),
            sampleAt: new Date().toISOString(),
            position: 3,
            utilization: { cpu: 42, gpu: null, memory: 55 },
        },
    ]

    const { readPanelNodes } = loadPanelData({
        '@fullstack-starter/shared': shared,
        '@/components/monitor/data': {
            monitor: async () => ({ nodes: serverTree, folders: [] }),
            online: (ts) => Boolean(ts && Date.now() - Date.parse(ts) < 60_000),
            primary: () => undefined,
        },
        '@/lib/native/desktop': {
            localNodeId: 'this-machine',
            utilizationMetrics: ['cpu', 'gpu', 'memory'],
            extraTrayMetrics: ['network', 'power', 'temperature', 'storage', 'system'],
        },
    })

    const localTrayNode = {
        id: 'this-machine',
        name: 'Gabors-MacBook-Pro.local',
        status: 'Live',
        favorite: false,
        sampleAt: new Date().toISOString(),
        values: { cpu: 12, gpu: 4, memory: 68 },
    }
    const controller = new AbortController()

    // Desktop default: This machine is first and none of the matching remote IDs duplicate it.
    const defaultDesktop = await readPanelNodes({
        pinnedNode: '',
        favoriteIds: new Set(),
        groups: ['cpu', 'gpu', 'memory'],
        overload: false,
        signal: controller.signal,
        local: {
            pairedId: 'active-mac',
            host: { hostname: 'gabors-macbook-pro', platform: 'darwin', arch: 'arm64' },
            node: localTrayNode,
        },
    })
    assert.deepEqual(
        Array.from(defaultDesktop, (n) => n.id),
        ['this-machine', 'linux-prod'],
    )

    // Desktop when explicitly pinning another remote node: remote node first, This machine second.
    const pinnedRemote = await readPanelNodes({
        pinnedNode: 'linux-prod',
        favoriteIds: new Set(['old-mac-2']),
        groups: ['cpu', 'gpu', 'memory'],
        overload: false,
        signal: controller.signal,
        local: {
            pairedId: 'active-mac',
            host: { hostname: 'Gabors-MacBook-Pro.local', platform: 'darwin', arch: 'arm64' },
            node: localTrayNode,
        },
    })
    assert.deepEqual(
        Array.from(pinnedRemote, (n) => n.id),
        ['linux-prod', 'this-machine'],
    )
    assert.equal(pinnedRemote[1].favorite, true)

    // Web (no local desktop node): deduplicates matching server rows to a single live entry.
    const webNodes = await readPanelNodes({
        pinnedNode: '',
        favoriteIds: new Set(),
        groups: ['cpu', 'gpu', 'memory'],
        overload: false,
        signal: controller.signal,
    })
    assert.deepEqual(
        Array.from(webNodes, (n) => n.id),
        ['active-mac', 'linux-prod'],
    )
})
