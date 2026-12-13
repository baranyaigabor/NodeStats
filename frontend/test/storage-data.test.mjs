import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

const source = readFileSync(new URL('../src/components/monitor/storage-data.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
})
const exports = {}
vm.runInNewContext(outputText, { exports })
const { configuredStorageRate, storageVolumes, workloadStorageUsage, supportsDriveHealth } = exports

const read = (id, value) => ({ key: id + '.storage.read', value })

test('storage volume choices keep block I/O apart from capacity and drive health', () => {
    const volumes = storageVolumes([
        { key: 'storage.99.used', label: '/ used' },
        { key: 'storage.99.capacity', label: '/ capacity' },
        { key: 'storage.io.read', label: 'Workload disk read' },
        { key: 'storage.smart.123.temperature', label: 'SSD · Temperature' },
        { key: 'storage.smart.enabled', label: 'SMART enabled' },
    ])
    assert.deepEqual(
        Array.from(volumes, ([id, name]) => [id, name]),
        [
            ['storage.99', '/'],
            ['storage.io', 'Workload block I/O'],
        ],
    )
})

test('inferred Compose groups aggregate distinct active readings and count a measured zero', () => {
    const group = {
        id: 'my-project',
        members: [
            { id: 'web', running: true },
            { id: 'web', running: true },
            { id: 'db', running: true },
            { id: 'stopped', running: false },
            { id: 'cache', running: true },
        ],
    }
    const telemetry = [read('web', 120), read('db', 0), read('stopped', 40), read('cache', null)]
    const rates = new Map(telemetry.map((reading) => [reading.key, reading]))
    assert.equal(configuredStorageRate(rates, group, 'read').value, 120)
    assert.equal(configuredStorageRate(rates, group, 'read').reason, '2 of 3 active members reporting')
    assert.equal(configuredStorageRate(rates, group, 'write').value, null)
})

test('reported workload readings take priority even when explicitly unavailable', () => {
    const group = { id: 'my-project', members: [{ id: 'web', running: true }] }
    const telemetry = [read('my-project', null), read('web', 100)]
    const rates = new Map(telemetry.map((reading) => [reading.key, reading]))
    assert.equal(configuredStorageRate(rates, group, 'read'), telemetry[0])
})

test('workload storage prefers reported totals and falls back to a labeled member subtotal', () => {
    const group = { id: 'group' }
    const members = [
        { id: 'web' },
        { id: 'web' },
        { id: 'db' },
        { id: 'stopped', storageUsedBytes: 40 },
        { id: 'missing' },
    ]
    const measured = new Map([
        ['web.storage.used', { value: 120 }],
        ['db.storage.used', { value: 0 }],
    ])
    const subtotal = workloadStorageUsage(measured, group, members)
    assert.equal(subtotal.value, 160)
    assert.match(subtotal.reason, /3 of 4/)
    assert.equal(workloadStorageUsage(measured, { id: 'unknown' }).value, null)
    assert.equal(workloadStorageUsage(measured, { id: 'group', storageUsedBytes: 0 }, members).value, 0)
    measured.set('group.storage.used', { value: 200 })
    assert.equal(workloadStorageUsage(measured, group, members).value, 200)
})

test('drive health requires SMART capability on a desktop host', () => {
    const smart = { key: 'storage.smart.enabled', value: 1 }
    for (const platform of ['macos', 'windows', 'linux']) {
        assert.equal(supportsDriveHealth({ platform }, [smart]), true)
        assert.equal(supportsDriveHealth({ platform }, [{ key: 'storage.io.read', value: 100 }]), false)
        assert.equal(supportsDriveHealth({ platform }, [{ ...smart, value: 0 }]), false)
    }
    assert.equal(supportsDriveHealth({ platform: 'linux', workload: 'container' }, [smart]), false)
    assert.equal(supportsDriveHealth({ platform: 'docker' }, [smart]), false)
})
