/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const { spawn } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { mkdirSync } = require('node:fs')
const os = require('node:os')
const { join } = require('node:path')
const { createInterface } = require('node:readline')
const { openLocalHistory } = require('./local-history.cjs')

const emptyTasks = { available: false, processes: [], job: null }
const defaultIntervalMs = 1000
const minIntervalMs = 10
const maxIntervalMs = 60_000
const historyWriteIntervalMs = 1000

function clampIntervalMs(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return defaultIntervalMs
    return Math.min(maxIntervalMs, Math.max(minIntervalMs, Math.round(value)))
}

function createLocalCollector({ executable, stateDirectory, forward, server, spawnProcess = spawn }) {
    let child, history, historyError
    let enabled = false
    let intervalMs = defaultIntervalMs
    let lastHistoryWriteAt = 0
    let sample = { at: null, metrics: [] }
    const hostname = os.hostname()
    let node = { name: hostname, hostname, platform: process.platform, arch: process.arch }
    let status = 'stopped'
    let job = null
    const requests = new Map()

    function storage() {
        if (!history) {
            const path = stateDirectory()
            mkdirSync(path, { recursive: true, mode: 0o700 })
            history = openLocalHistory(join(path, 'local-history.sqlite'))
            if (!sample.at) sample = history.latest() ?? sample
        }
        return history
    }

    function sendCommand(message) {
        if (!child || !enabled || child.killed || !child.stdin?.writable) return false
        child.stdin.write(JSON.stringify(message) + '\n')
        return true
    }

    function shouldWriteHistory(nextSample) {
        if (intervalMs >= historyWriteIntervalMs || lastHistoryWriteAt === 0) return true
        const at = Date.parse(nextSample.at)
        if (!Number.isFinite(at)) return true
        return at - lastHistoryWriteAt >= historyWriteIntervalMs
    }

    function start() {
        const args = ['desktop-local', '--interval-ms', String(intervalMs)]
        if (server) args.push('--server', server)
        const running = spawnProcess(executable, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
        child = running
        status = 'starting'
        running.stdin.on('error', () => undefined)
        running.on('error', () => undefined)
        createInterface({ input: running.stdout }).on('line', (line) => {
            if (running !== child || !enabled) return
            let event
            try {
                event = JSON.parse(line)
            } catch {
                return
            }
            if (event.node) node = { ...event.node, hostname: event.node.hostname || hostname }
            if (event.sample) {
                sample = event.sample
                status = 'collecting'
                forward(sample)
                if (shouldWriteHistory(sample)) {
                    const at = Date.parse(sample.at)
                    lastHistoryWriteAt = Number.isFinite(at) ? at : Date.now()
                    try {
                        storage().append(sample)
                        historyError = false
                    } catch (error) {
                        if (!historyError) console.error('Could not save local metric history', error)
                        historyError = true
                    }
                }
            }
            if (event.id) requests.get(event.id)?.(event)
        })
        running.once('close', () => {
            child = undefined
            for (const finish of requests.values()) finish()
            status = enabled ? 'error' : 'stopped'
            if (enabled && running.killed) start()
        })
    }

    function setEnabled(value) {
        enabled = value
        if (enabled && !child) start()
        if (!enabled) {
            job = null
            child?.kill()
        }
    }

    function setIntervalMs(nextMs) {
        const next = clampIntervalMs(nextMs)
        if (next === intervalMs) return intervalMs
        intervalMs = next
        sendCommand({ type: 'setInterval', intervalMs })
        return intervalMs
    }

    function request(type, fields) {
        if (!child || !enabled || child.killed || requests.size >= 8) return Promise.resolve()
        const id = randomUUID()
        return new Promise((resolve) => {
            const finish = (result) => {
                clearTimeout(timer)
                requests.delete(id)
                resolve(result)
            }
            const timer = setTimeout(finish, 5000)
            requests.set(id, finish)
            child.stdin.write(JSON.stringify({ type, id, ...fields }) + '\n', (error) => {
                if (error) finish()
            })
        })
    }

    return {
        setEnabled,
        setIntervalMs,
        getIntervalMs: () => intervalMs,
        isEnabled: () => enabled,
        close() {
            setEnabled(false)
            history?.close()
        },
        snapshot() {
            if (!history && !historyError) {
                try {
                    storage()
                } catch (error) {
                    console.error('Could not open local metric history', error)
                    historyError = true
                }
            }
            return { node, sample, status }
        },
        series: (start, end, keys, relative) => storage().series(start, end, keys, relative),
        async tasks() {
            const result = await request('processes')
            return result?.processes ? { available: true, processes: result.processes, job } : emptyTasks
        },
        async forceQuit(pid, started) {
            if (job?.status === 'sent') throw new Error('A force quit is already in progress.')
            const result = await request('processes')
            const target = result?.processes.find(
                (item) => item.pid === pid && item.started === started && item.canQuit,
            )
            if (!target) throw new Error('This process is no longer eligible for force quit.')
            if (job?.status === 'sent') throw new Error('A force quit is already in progress.')
            const current = { id: randomUUID(), name: target.name, pid, status: 'sent' }
            job = current
            const outcome = await request('forceQuit', { pid, started })
            if (job === current) job = { ...current, status: outcome?.status ?? 'unknown' }
        },
    }
}

module.exports = { createLocalCollector }
