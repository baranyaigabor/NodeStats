/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const { spawn } = require('node:child_process')
const { createHash } = require('node:crypto')
const { existsSync } = require('node:fs')
const { readFile } = require('node:fs/promises')
const { join } = require('node:path')
const { createInterface } = require('node:readline')

const validNodeId = (id) => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)

function collectorExecutable(app, root) {
    const filename = process.platform === 'win32' ? 'nodestats.exe' : 'nodestats'
    return join(app.isPackaged ? process.resourcesPath : join(root, '.generated'), 'collector', filename)
}

function createCollector({ app, config, root, publish, onConfig }) {
    const server = new URL(config.apiUrl).origin
    const executable = collectorExecutable(app, root)
    let processHandle
    let account = null
    let taskManagement = false
    let workloadManagement = false
    let nodeId
    let status = { status: 'stopped', account }
    const update = (next) => {
        status = { ...next, account, nodeId }
        publish(status)
    }

    function stop() {
        const child = processHandle
        if (!child) return Promise.resolve()
        return new Promise((resolve) => {
            child.once('close', resolve)
            child.kill()
        })
    }

    async function sync(user, enabled, allowTasks, allowWorkloads) {
        if (
            enabled &&
            account === user &&
            processHandle &&
            taskManagement === allowTasks &&
            workloadManagement === allowWorkloads
        )
            return
        if (processHandle) await stop()
        account = user
        taskManagement = allowTasks
        workloadManagement = allowWorkloads
        nodeId = undefined
        if (!user) {
            update({ status: 'stopped' })
            return
        }
        const key = createHash('sha256')
            .update(JSON.stringify([server, user]))
            .digest('hex')
        const state = join(app.getPath('userData'), 'collector', key)
        try {
            const saved = JSON.parse(await readFile(join(state, 'identity.json'), 'utf8'))
            if (saved.server === server && validNodeId(saved.nodeId)) nodeId = saved.nodeId
        } catch {
            // The collector creates or validates the identity when it starts.
        }
        if (!enabled) {
            update({ status: 'stopped' })
            return
        }
        if (!existsSync(executable)) {
            update({ status: 'error', message: 'The collector is missing. Reinstall NodeStats.' })
            return
        }
        const environment = { ...process.env }
        delete environment.NODESTATS_NAME
        delete environment.NODESTATS_WORKLOAD
        const args = ['run', '--server', server, '--state-dir', state, '--desktop-events', '--desktop-samples']
        if (taskManagement) args.push('--allow-task-management')
        if (workloadManagement) args.push('--allow-workload-management')
        const child = spawn(executable, args, {
            env: environment,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
        })
        child.stdin.on('error', () => undefined)
        processHandle = child
        update({ status: 'starting' })
        let diagnostic = ''
        child.stderr.setEncoding('utf8')
        child.stderr.on('data', (text) => {
            diagnostic = (diagnostic + text).slice(-1000)
        })
        createInterface({ input: child.stdout }).on('line', (line) => {
            try {
                const event = JSON.parse(line)
                if (event.status === 'pairing' && /^[A-HJ-NP-Z2-9]{8}$/.test(event.code))
                    update({ status: 'pairing', code: event.code })
                if (event.status === 'reporting' && validNodeId(event.nodeId)) {
                    nodeId = event.nodeId
                    update({ status: 'reporting' })
                }
                if (
                    event.status === 'config' &&
                    (event.refreshIntervalMs === null ||
                        (Number.isInteger(event.refreshIntervalMs) &&
                            event.refreshIntervalMs >= 10 &&
                            event.refreshIntervalMs <= 60_000))
                ) {
                    onConfig?.(event.refreshIntervalMs)
                }
            } catch {
                // Ignore diagnostic output.
            }
        })
        child.once('error', (error) => {
            diagnostic = error.message
        })
        child.once('close', () => {
            processHandle = undefined
            update(
                child.killed
                    ? { status: 'stopped' }
                    : { status: 'error', message: diagnostic.trim() || 'The collector stopped unexpectedly.' },
            )
        })
    }
    let queue = Promise.resolve()
    return {
        sync(user, enabled, allowTasks = false, allowWorkloads = false) {
            const action = queue.then(() => sync(user, enabled, allowTasks, allowWorkloads))
            queue = action.catch(() => undefined)
            return action
        },
        forward(sample) {
            const input = processHandle?.stdin
            if (input?.writable && !input.writableLength) {
                const metrics = sample.metrics.filter(({ key }) => !key.startsWith('storage.smart.'))
                input.write(JSON.stringify({ ...sample, metrics, desktopApp: true }) + '\n')
            }
        },
        stop,
        status: () => status,
    }
}

module.exports = { createCollector, collectorExecutable }
