import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { createLocalCollector } = require('../src/local-collector.cjs')

function makeCollector() {
    const dir = mkdtempSync(join(tmpdir(), 'nodestats-details-'))
    const sent = []
    let stdout
    const child = new EventEmitter()
    child.killed = false
    child.stdout = new PassThrough()
    stdout = child.stdout
    child.stdin = new PassThrough()
    child.stdin.on('data', (chunk) => {
        for (const line of chunk.toString().split('\n').filter(Boolean)) {
            sent.push(JSON.parse(line))
        }
    })
    child.kill = () => {
        child.killed = true
        child.emit('close', 0)
    }

    const collector = createLocalCollector({
        executable: '/fake/nodestats',
        stateDirectory: () => dir,
        forward: () => {},
        spawnProcess: () => child,
    })
    collector.setEnabled(true)
    return { collector, dir, sent, stdout }
}

test('localCollector.processDetails sends processDetails command and returns payload', async () => {
    const { collector, dir, sent, stdout } = makeCollector()
    try {
        const pending = collector.processDetails(42, '12345')
        await new Promise((resolve) => setImmediate(resolve))
        assert.equal(sent.length, 1)
        assert.equal(sent[0].type, 'processDetails')
        assert.equal(sent[0].pid, 42)
        assert.equal(sent[0].started, '12345')

        const details = {
            pid: 42,
            started: '12345',
            collectedAt: '2026-12-24T12:00:00.000Z',
            threads: { ok: true, value: 3 },
            openFiles: { ok: true, value: { count: 2, paths: ['/dev/null'] } },
            ports: { ok: true, value: { connectionCount: 0, ports: [] } },
            container: { ok: false, reason: 'unsupported' },
            service: { ok: true, value: null },
            exe: { ok: true, value: '/bin/sleep' },
            command: { ok: true, value: 'sleep 30' },
            priority: { ok: true, value: 0 },
        }
        stdout.write(JSON.stringify({ id: sent[0].id, status: 'ok', details }) + '\n')
        assert.deepEqual(await pending, details)
    } finally {
        collector.close()
        rmSync(dir, { recursive: true, force: true })
    }
})

test('desktop main and preload wire desktop:local-process-details IPC', () => {
    const main = readFileSync(new URL('../src/main.cjs', import.meta.url), 'utf8')
    const preload = readFileSync(new URL('../src/preload.cjs', import.meta.url), 'utf8')
    assert.match(main, /ipcMain\.handle\('desktop:local-process-details'/)
    assert.match(main, /localCollector\.processDetails\(pid,\s*started\)/)
    assert.match(preload, /localProcessDetails:.*desktop:local-process-details/)
})
