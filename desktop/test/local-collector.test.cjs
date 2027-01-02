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

test('local-only extra metrics join the kept sample and history but are never forwarded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodestats-local-extra-'))
    const { calls, spawnProcess } = fakeSpawn()
    const forwarded = []
    let extra = [
        { key: 'frame.time.p99', label: 'Frame time (99th percentile)', unit: 'ms', value: 21.5, group: 'system' },
        { key: 'cpu.usage', label: 'Duplicate', unit: '%', value: 99, group: 'cpu' },
        { key: 'throttle.power', label: 'Power limit', unit: 'state', value: null, group: 'system' },
    ]
    const collector = createLocalCollector({
        executable: '/collector',
        stateDirectory: () => dir,
        forward: (sample) => forwarded.push(sample),
        extraMetrics: () => extra,
        spawnProcess,
    })
    try {
        collector.setEnabled(true)
        const at = Math.floor(Date.now() / 1000) * 1000 - 1000
        const emit = (offset) =>
            calls[0].child.stdout.write(
                JSON.stringify({
                    sample: {
                        at: new Date(at + offset).toISOString(),
                        metrics: [
                            { key: 'cpu.usage', label: 'CPU', group: 'cpu', unit: '%', value: 12, scope: 'host' },
                        ],
                    },
                }) + '\n',
            )
        emit(0)
        await new Promise((resolve) => setTimeout(resolve, 25))

        assert.deepEqual(
            forwarded[0].metrics.map(({ key }) => key),
            ['cpu.usage'],
        )
        const kept = collector.snapshot().sample.metrics
        assert.deepEqual(
            kept.map(({ key }) => key),
            ['cpu.usage', 'frame.time.p99', 'throttle.power'],
        )
        assert.equal(kept[0].value, 12, 'a collector reading is never replaced by an extra one')
        const history = await collector.series(at - 1000, at + 2000, ['frame.time.p99', 'throttle.power'], false)
        assert.equal(history.series['frame.time.p99'].length, 1)
        assert.equal(history.series['frame.time.p99'][0].value, 21.5)
        assert.deepEqual(history.series['throttle.power'], [], 'a missing reading is not stored')

        extra = []
        emit(1000)
        await new Promise((resolve) => setTimeout(resolve, 25))
        assert.deepEqual(
            collector.snapshot().sample.metrics.map(({ key }) => key),
            ['cpu.usage'],
        )

        extra = null
        emit(2000)
        await new Promise((resolve) => setTimeout(resolve, 25))
        assert.equal(collector.snapshot().sample.at, new Date(at + 2000).toISOString())
        assert.equal(collector.snapshot().status, 'collecting')
    } finally {
        collector.close()
        await new Promise((resolve) => setTimeout(resolve, 25))
        rmSync(dir, { recursive: true, force: true })
    }
})

test('the snapshot carries the latest local sections and forgets them when the collector stops', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodestats-local-sections-'))
    const { spawnProcess, calls } = fakeSpawn()
    const collector = createLocalCollector({
        executable: '/collector',
        stateDirectory: () => dir,
        forward: () => undefined,
        spawnProcess,
    })
    const line = (at, fields) =>
        JSON.stringify({ sample: { at: new Date(at).toISOString(), metrics: [] }, ...fields }) + '\n'
    try {
        collector.setEnabled(true)
        const { child } = calls[0]
        const now = Date.now()
        child.stdout.write(JSON.stringify({ node: { name: 'host' }, status: 'local' }) + '\n')
        child.stdout.write(line(now, { cpuTopology: { status: 'ok', cpus: [] }, osLimits: { status: 'ok' } }))
        child.stdout.write(line(now + 1000, { osLimits: { status: 'stale' } }))
        child.stdout.write(JSON.stringify({ id: 'request', processes: [] }) + '\n')
        await new Promise((resolve) => setTimeout(resolve, 25))

        assert.deepEqual(collector.snapshot().sections, {
            cpuTopology: { status: 'ok', cpus: [] },
            osLimits: { status: 'stale' },
        })

        collector.setEnabled(false)
        await new Promise((resolve) => setTimeout(resolve, 25))
        assert.equal('sections' in collector.snapshot(), false)
    } finally {
        collector.close()
        await new Promise((resolve) => setTimeout(resolve, 25))
        rmSync(dir, { recursive: true, force: true })
    }
})

test('a failed bounded history read rejects only that request and later reads still succeed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodestats-local-history-reads-'))
    const { calls, spawnProcess } = fakeSpawn()
    const collector = createLocalCollector({
        executable: '/collector',
        stateDirectory: () => dir,
        forward: () => {},
        spawnProcess,
    })

    try {
        collector.setEnabled(true)
        const at = Math.floor(Date.now() / 1000) * 1000
        const sample = {
            at: new Date(at).toISOString(),
            metrics: [{ key: 'cpu.usage', label: 'CPU', group: 'cpu', unit: '%', value: 7, scope: 'host' }],
        }
        calls[0].child.stdout.write(JSON.stringify({ sample }) + '\n')
        await new Promise((resolve) => setTimeout(resolve, 25))

        await assert.rejects(collector.series(at - 1000, at + 1000, null, true))
        const recovered = await collector.series(at - 1000, at + 1000, ['cpu.usage'], true)
        assert.equal(recovered.series['cpu.usage'].length, 1)
        assert.equal(recovered.series['cpu.usage'][0].value, 7)
    } finally {
        collector.close()
        await new Promise((resolve) => setTimeout(resolve, 25))
        rmSync(dir, { recursive: true, force: true })
    }
})

test('local tasks transmit more than 1000 rows with totals and truncated across chunked stdout, and forceQuit resolves directly without re-listing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodestats-local-tasks-'))
    const { calls, spawnProcess } = fakeSpawn()
    const collector = createLocalCollector({
        executable: '/collector',
        stateDirectory: () => dir,
        forward: () => undefined,
        spawnProcess,
    })
    try {
        collector.setEnabled(true)
        const { child } = calls[0]
        const processes = Array.from({ length: 1200 }, (_, i) => ({
            pid: 100 + i,
            started: String(1_700_000_000_000_000 + i),
            name: `worker-${i}`,
            cpu: i === 0 ? 12.5 : 0.0,
            memory: 1024 * 1024,
            canQuit: true,
            status: i < 5 ? 'Running' : 'Sleeping',
            exe: `/usr/local/bin/worker-${i}`,
            command: `/usr/local/bin/worker-${i} --index=${i} --label=long-value-to-stress-line-buffering`,
        }))
        const totals = { count: 1205, running: 5, sleeping: 1200, cpu: 12.5, memory: 1205 * 1024 * 1024 }

        const tasksPromise = collector.tasks()
        const request = child.writes.at(-1)
        assert.deepEqual(request, { type: 'processes', id: request.id })
        const payload = JSON.stringify({ id: request.id, processes, totals, truncated: true }) + '\n'
        // Stream in 16 KB chunks to verify line buffering handles large multi-chunk JSON lines.
        for (let offset = 0; offset < payload.length; offset += 16_384) {
            child.stdout.write(payload.slice(offset, offset + 16_384))
        }

        const result = await tasksPromise
        assert.equal(result.available, true)
        assert.equal(result.processes.length, 1200)
        assert.deepEqual(result.totals, totals)
        assert.equal(result.truncated, true)
        assert.equal(result.job, null)

        // Force quit sends the command straight to the collector without issuing another `processes` request.
        const writesBefore = child.writes.length
        const quitPromise = collector.forceQuit(1299, String(1_700_000_000_000_000 + 1199))
        assert.equal(child.writes.length, writesBefore + 1)
        const quitCommand = child.writes.at(-1)
        assert.deepEqual(quitCommand, {
            type: 'forceQuit',
            id: quitCommand.id,
            pid: 1299,
            started: String(1_700_000_000_000_000 + 1199),
        })
        child.stdout.write(JSON.stringify({ id: quitCommand.id, status: 'stopped' }) + '\n')
        await quitPromise
        const after = collector.tasks()
        const afterReq = child.writes.at(-1)
        child.stdout.write(
            JSON.stringify({
                id: afterReq.id,
                processes: [],
                totals: { count: 0, running: 0, sleeping: 0, cpu: 0, memory: 0 },
                truncated: false,
            }) + '\n',
        )
        const afterResult = await after
        assert.equal(afterResult.job.status, 'stopped')
        assert.equal(afterResult.job.name, 'worker-1199')

        // Force quit for a pid not previously listed still goes straight to the collector (no snapshot lookup).
        const writesBeforeUnknown = child.writes.length
        const unknownQuit = collector.forceQuit(5555, '999999')
        assert.equal(child.writes.length, writesBeforeUnknown + 1)
        const unknownCommand = child.writes.at(-1)
        assert.deepEqual(unknownCommand, {
            type: 'forceQuit',
            id: unknownCommand.id,
            pid: 5555,
            started: '999999',
        })
        child.stdout.write(JSON.stringify({ id: unknownCommand.id, status: 'unavailable' }) + '\n')
        await unknownQuit
        const afterUnknown = collector.tasks()
        const afterUnknownReq = child.writes.at(-1)
        child.stdout.write(JSON.stringify({ id: afterUnknownReq.id, processes: [] }) + '\n')
        const afterUnknownResult = await afterUnknown
        assert.equal(afterUnknownResult.job.status, 'unavailable')
        assert.equal(afterUnknownResult.job.name, 'Process 5555')
    } finally {
        collector.close()
        await new Promise((resolve) => setTimeout(resolve, 25))
        rmSync(dir, { recursive: true, force: true })
    }
})

test('local processAction and processPath send exact commands and preserve typed outcomes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodestats-local-action-'))
    const { calls, spawnProcess } = fakeSpawn()
    const collector = createLocalCollector({
        executable: '/collector',
        stateDirectory: () => dir,
        forward: () => undefined,
        spawnProcess,
    })
    try {
        collector.setEnabled(true)
        const { child } = calls[0]

        const tasksPromise = collector.tasks()
        const tasksReq = child.writes.at(-1)
        child.stdout.write(
            JSON.stringify({
                id: tasksReq.id,
                processes: [{ pid: 42, started: '100', name: 'Editor', cpu: 1, memory: 1024, canQuit: true }],
                totals: { count: 1, running: 1, sleeping: 0, cpu: 1, memory: 1024 },
                truncated: false,
            }) + '\n',
        )
        const list = await tasksPromise
        assert.equal(list.processActionSupported, true)

        const actionPromise = collector.processAction({
            pid: 42,
            started: '100',
            action: 'quit',
            scope: 'tree',
        })
        const actionReq = child.writes.at(-1)
        assert.deepEqual(actionReq, {
            type: 'processAction',
            id: actionReq.id,
            pid: 42,
            started: '100',
            action: 'quit',
            scope: 'tree',
        })
        child.stdout.write(
            JSON.stringify({
                id: actionReq.id,
                status: 'stillRunning',
                counts: { done: 2, skipped: 1, failed: 0 },
                reason: 'The process is still running and may be asking to save unsaved work.',
            }) + '\n',
        )
        const job = await actionPromise
        assert.equal(job.name, 'Editor')
        assert.equal(job.status, 'stillRunning')
        assert.deepEqual(job.counts, { done: 2, skipped: 1, failed: 0 })
        assert.match(job.reason, /save/i)

        const pathPromise = collector.processPath(42, '100')
        const pathReq = child.writes.at(-1)
        assert.deepEqual(pathReq, { type: 'processPath', id: pathReq.id, pid: 42, started: '100' })
        child.stdout.write(
            JSON.stringify({ id: pathReq.id, status: 'ok', path: '/Applications/Editor.app/Contents/MacOS/Editor' }) +
                '\n',
        )
        assert.equal(await pathPromise, '/Applications/Editor.app/Contents/MacOS/Editor')

        const badPathPromise = collector.processPath(42, '999')
        const badPathReq = child.writes.at(-1)
        child.stdout.write(JSON.stringify({ id: badPathReq.id, status: 'unavailable' }) + '\n')
        assert.equal(await badPathPromise, null)
    } finally {
        collector.close()
        await new Promise((resolve) => setTimeout(resolve, 25))
        rmSync(dir, { recursive: true, force: true })
    }
})

test('local startupAction sends startupItemAction and returns observed live state', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodestats-local-startup-'))
    const { calls, spawnProcess } = fakeSpawn()
    const collector = createLocalCollector({
        executable: '/collector',
        stateDirectory: () => dir,
        forward: () => undefined,
        spawnProcess,
    })
    try {
        collector.setEnabled(true)
        const { child } = calls[0]
        const promise = collector.startupAction('launchAgent:0123456789abcdef', 'disable')
        const req = child.writes.at(-1)
        assert.deepEqual(req, {
            type: 'startupItemAction',
            id: req.id,
            itemId: 'launchAgent:0123456789abcdef',
            action: 'disable',
        })
        child.stdout.write(
            JSON.stringify({
                id: req.id,
                status: 'done',
                itemId: 'launchAgent:0123456789abcdef',
                action: 'disable',
                observed: { enabled: false, running: false },
            }) + '\n',
        )
        assert.deepEqual(await promise, {
            status: 'done',
            itemId: 'launchAgent:0123456789abcdef',
            action: 'disable',
            observed: { enabled: false, running: false },
        })
    } finally {
        collector.close()
        await new Promise((resolve) => setTimeout(resolve, 25))
        rmSync(dir, { recursive: true, force: true })
    }
})

test('local collector summary() returns only summary metrics and hardwareHealth', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodestats-local-summary-'))
    const { calls, spawnProcess } = fakeSpawn()
    const collector = createLocalCollector({
        executable: '/collector',
        stateDirectory: () => dir,
        forward: () => undefined,
        spawnProcess,
    })
    try {
        collector.setEnabled(true)
        const { child } = calls[0]
        const at = new Date().toISOString()
        child.stdout.write(
            JSON.stringify({
                sample: {
                    at,
                    metrics: [
                        { key: 'cpu.usage', group: 'cpu', unit: '%', value: 42 },
                        { key: 'memory.usage', group: 'memory', unit: '%', value: 60 },
                        { key: 'disk.io.queue', group: 'disk', unit: 'ops', value: 5 },
                        { key: 'storage.root.usage', group: 'storage', unit: '%', value: 70 },
                        { key: 'system.uptime', group: 'system', unit: 's', value: 1200 },
                        { key: 'sensor.fan.rpm', group: 'fan', unit: 'RPM', value: 1800 },
                    ],
                },
                hardwareHealth: { checks: [] },
                cleanupInventory: { collectedAt: at, resources: [] },
                processSample: { collectedAt: at, status: 'ok', processes: [] },
            }) + '\n',
        )
        await new Promise((resolve) => setTimeout(resolve, 30))
        const summary = collector.summary()
        assert.deepEqual(
            summary.sample.metrics.map(({ key }) => key),
            ['cpu.usage', 'memory.usage', 'storage.root.usage', 'system.uptime'],
        )
        assert.deepEqual(summary.sections, { hardwareHealth: { checks: [] } })
        assert.equal(collector.summary().sample, summary.sample)
    } finally {
        collector.close()
        await new Promise((resolve) => setTimeout(resolve, 25))
        rmSync(dir, { recursive: true, force: true })
    }
})
