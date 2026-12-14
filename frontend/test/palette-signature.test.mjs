import test from 'node:test'
import assert from 'node:assert/strict'
import { workspaceSignature } from '../src/components/palette/palette-signature.ts'
import { node, workload } from './palette-fixtures.mjs'

const input = (overrides = {}) => ({
    account: 'alice',
    machine: node('local', 'This machine', { workloads: [workload('w1', 'nginx')] }),
    remoteNodes: [node('n1', 'web-1', { workloads: [workload('w2', 'redis', { composeProject: 'shop' })] })],
    folders: [{ id: 'f1', name: 'Production' }],
    localWorkloadControl: false,
    localTaskControl: false,
    ...overrides,
})

test('live readings and timestamps do not change the signature', () => {
    const base = workspaceSignature(input())
    const polled = input({
        machine: node('local', 'This machine', {
            lastSeen: '2030-05-05T05:05:05.000Z',
            cpu: 93,
            memory: 71,
            storageUsedBytes: 123,
            workloads: [workload('w1', 'nginx', { cpu: 50, memoryBytes: 2048 })],
        }),
        remoteNodes: [
            node('n1', 'web-1', {
                lastSeen: '2031-01-01T00:00:00.000Z',
                cpu: 12,
                workloads: [workload('w2', 'redis', { composeProject: 'shop', cpu: 99 })],
            }),
        ],
    })
    assert.equal(workspaceSignature(polled), base)
})

test('every fact that changes an entry changes the signature', () => {
    const base = workspaceSignature(input())
    const changed = [
        input({ account: 'bob' }),
        input({ localWorkloadControl: true }),
        input({ localTaskControl: true }),
        input({ folders: [{ id: 'f1', name: 'Staging' }] }),
        input({ machine: undefined }),
        input({ remoteNodes: [] }),
        input({
            remoteNodes: [node('n1', 'web-2', { workloads: [workload('w2', 'redis', { composeProject: 'shop' })] })],
        }),
        input({
            remoteNodes: [
                node('n1', 'web-1', {
                    workloads: [workload('w2', 'redis', { running: false, composeProject: 'shop' })],
                }),
            ],
        }),
        input({
            remoteNodes: [node('n1', 'web-1', { workloads: [workload('w2', 'redis', { composeProject: 'blog' })] })],
        }),
        input({
            remoteNodes: [
                node('n1', 'web-1', {
                    folderId: 'f1',
                    workloads: [workload('w2', 'redis', { composeProject: 'shop' })],
                }),
            ],
        }),
        input({
            remoteNodes: [
                node('n1', 'web-1', {
                    capabilities: { readOnly: true },
                    workloads: [workload('w2', 'redis', { composeProject: 'shop' })],
                }),
            ],
        }),
        input({
            remoteNodes: [
                node('n1', 'web-1', {
                    desktopApp: true,
                    workloads: [workload('w2', 'redis', { composeProject: 'shop' })],
                }),
            ],
        }),
    ]
    const signatures = new Set([base, ...changed.map(workspaceSignature)])
    assert.equal(signatures.size, changed.length + 1)
})

test('the signature is stable for equal input built twice', () => {
    assert.equal(workspaceSignature(input()), workspaceSignature(input()))
})
