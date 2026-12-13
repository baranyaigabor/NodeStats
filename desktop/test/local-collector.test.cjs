/* eslint-disable @typescript-eslint/no-require-imports -- Node test for the Electron main process. */
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { PassThrough, Writable } = require('node:stream')
const { test } = require('node:test')
const { createLocalCollector } = require('../src/local-collector.cjs')

function fakeSpawn() {
    const calls = []
    const spawnProcess = (executable, args, options) => {
        const child = new EventEmitter()
        child.writes = []
        child.killed = false
        child.stdout = new PassThrough()
        child.stdin = new Writable({
            write(chunk, _encoding, callback) {
                child.writes.push(JSON.parse(chunk.toString()))
                callback()
            },
        })
        child.kill = () => {
            child.killed = true
            child.stdout.end()
            setImmediate(() => child.emit('close', null, 'SIGTERM'))
            return true
        }
        calls.push({ executable, args, options, child })
        return child
    }
    return { calls, spawnProcess }
}

test('local collector supports 10ms–60s intervals cleanly, forwards every sample, and throttles SQLite history writes to 1s', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodestats-local-collector-'))
    const { calls, spawnProcess } = fakeSpawn()
    const forwarded = []
    const collector = createLocalCollector({
        executable: '/collector',
        stateDirectory: () => dir,
        forward: (sample, metalFps) => forwarded.push({ sample, metalFps }),
        spawnProcess,
    })

    try {
        collector.setEnabled(true)
        assert.equal(calls.length, 1)
        assert.deepEqual(calls[0].args, ['desktop-local', '--interval-ms', '1000'])

        assert.equal(collector.setIntervalMs(5), 10)
        assert.deepEqual(calls[0].child.writes, [{ type: 'setInterval', intervalMs: 10 }])
        assert.equal(collector.setIntervalMs(10), 10)
        assert.equal(collector.setIntervalMs(99_999), 60_000)
        assert.deepEqual(calls[0].child.writes.at(-1), { type: 'setInterval', intervalMs: 60_000 })
        assert.equal(collector.setIntervalMs(200), 200)
        assert.equal(collector.getIntervalMs(), 200)

        const baseAt = Math.floor(Date.now() / 1000) * 1000 - 2000
        const metalFps = { pid: 123, at: baseAt, value: 119.5 }
        for (let i = 0; i < 6; i++) {
            const at = new Date(baseAt + i * 200).toISOString()
            const sample = {
                at,
                metrics: [{ key: 'cpu.usage', label: 'CPU', group: 'cpu', unit: '%', value: 10 + i, scope: 'host' }],
            }
            calls[0].child.stdout.write(JSON.stringify({ sample, ...(i === 0 && { metalFps }) }) + '\n')
        }
        await new Promise((resolve) => setTimeout(resolve, 25))

        assert.equal(forwarded.length, 6)
        assert.deepEqual(forwarded[0].metalFps, metalFps)
        assert.equal(forwarded[0].sample.metalFps, undefined)
        assert.equal(forwarded[1].metalFps, undefined)
        assert.equal(collector.snapshot().sample.metalFps, undefined)
        assert.equal(collector.snapshot().sample.metrics[0].value, 15)
        const history = await collector.series(baseAt - 1000, baseAt + 2000, ['cpu.usage'], true)
        assert.equal(history.series['cpu.usage'].length, 2)

        collector.setEnabled(false)
        await new Promise((resolve) => setTimeout(resolve, 25))
        collector.setEnabled(true)
        assert.equal(calls.length, 2)
        assert.deepEqual(calls[1].args, ['desktop-local', '--interval-ms', '200'])
    } finally {
        collector.close()
        await new Promise((resolve) => setTimeout(resolve, 25))
        rmSync(dir, { recursive: true, force: true })
    }
})

test('local workload actions use the desktop collector and retain Start for a stopped engine', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodestats-local-workload-'))
    const { spawnProcess, calls } = fakeSpawn()
    const collector = createLocalCollector({
        executable: '/collector',
        stateDirectory: () => dir,
        forward: () => undefined,
        spawnProcess,
    })
    const target = 'workload.docker.012345abcdef'
    try {
        collector.setEnabled(true)
        const { child } = calls[0]
        const sample = {
            at: new Date().toISOString(),
            metrics: [
                { key: target + '.present', scope: 'Docker runtime', value: 0 },
                { key: target + '.control', value: 1 },
            ],
        }
        child.stdout.write(JSON.stringify({ sample }) + '\n')
        assert.equal(collector.workloadActions(target).available, false)
        collector.setWorkloadManagement(true)
        assert.equal(collector.workloadActions(target).available, true)
        const action = collector.runWorkloadAction(target, 'start')
        const command = child.writes.at(-1)
        assert.deepEqual(command, { type: 'workloadAction', id: command.id, target, operation: 'start' })
        await assert.rejects(collector.runWorkloadAction(target, 'start'), /in progress/)
        child.stdout.write(JSON.stringify({ id: command.id, status: 'done' }) + '\n')
        assert.equal((await action).job.status, 'done')
        const logs = collector.runWorkloadAction(target, 'logs')
        const pending = child.writes.at(-1)
        collector.setWorkloadManagement(false)
        child.stdout.write(JSON.stringify({ id: pending.id, status: 'done', logs: 'private' }) + '\n')
        assert.deepEqual(await logs, { available: false, job: null })
        collector.setWorkloadManagement(true)
        assert.equal(collector.workloadActions(target).job, null)
        collector.setWorkloadManagement(false)
        await assert.rejects(collector.runWorkloadAction(target, 'start'), /unavailable/)
    } finally {
        collector.close()
        await new Promise((resolve) => setTimeout(resolve, 25))
        rmSync(dir, { recursive: true, force: true })
    }
})
