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
        forward: (sample) => forwarded.push(sample),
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
        for (let i = 0; i < 6; i++) {
            const at = new Date(baseAt + i * 200).toISOString()
            const sample = {
                at,
                metrics: [{ key: 'cpu.usage', label: 'CPU', group: 'cpu', unit: '%', value: 10 + i, scope: 'host' }],
            }
            calls[0].child.stdout.write(JSON.stringify({ sample }) + '\n')
        }
        await new Promise((resolve) => setTimeout(resolve, 25))

        assert.equal(forwarded.length, 6)
        assert.equal(collector.snapshot().sample.metrics[0].value, 15)
        const [history, narrow] = await Promise.all([
            collector.series(baseAt - 1000, baseAt + 2000, ['cpu.usage'], true),
            collector.series(baseAt, baseAt + 500, ['cpu.usage'], false),
        ])
        assert.equal(history.series['cpu.usage'].length, 2)
        assert.equal(narrow.series['cpu.usage'].length, 1)
        assert.equal(narrow.series['cpu.usage'][0].value, 10)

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
