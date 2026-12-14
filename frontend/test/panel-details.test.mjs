import assert from 'node:assert/strict'
import test from 'node:test'
import * as shared from '@fullstack-starter/shared'
import * as workspacePanel from '@fullstack-starter/shared/workspace-panel'
import { loadTs, plain } from './support/load-ts.mjs'

const source = (name) => new URL(`../src/components/desktop/${name}`, import.meta.url)
const dockerId = 'workload.docker.0123456789ab'
const otherId = 'workload.docker.ba9876543210'
const kubeId = 'workload.kubernetes.0123456789ab'

const monitorData = {
    online: (at) => at !== null && at !== 'old',
    monitor: async () => undefined,
    networkReadings: (metrics) => [
        { reading: metrics.find((metric) => metric.key === 'network.download') },
        { reading: metrics.find((metric) => metric.key === 'network.upload') },
    ],
    primary: (_group, metrics) => metrics[0],
}
const desktopStub = {
    localNodeId: 'this-machine',
    utilizationMetrics: ['cpu', 'gpu', 'memory'],
    extraTrayMetrics: ['network', 'power', 'temperature', 'storage', 'system'],
}
const panelData = loadTs(source('panel-data.ts'), {
    '@fullstack-starter/shared': shared,
    '@/components/monitor/data': monitorData,
    '@/lib/native/desktop': desktopStub,
})
const details = loadTs(source('panel-details.ts'), {})
const nodeDetails = loadTs(source('panel-node-details.ts'), {
    '@fullstack-starter/shared': shared,
    '@fullstack-starter/shared/workspace-panel': workspacePanel,
    '@/components/monitor/data': monitorData,
    '@/components/monitor/NodeContextMenu': {
        workloadOperations(item, running = item.running) {
            if (item.kind === 'vm') return []
            if (item.level && !item.control && !item.deployment) return []
            if (item.kind === 'kubernetes' && !item.deployment) return item.control ? ['restart', 'logs'] : ['logs']
            return running ? ['stop', 'restart', 'logs'] : ['start', 'logs']
        },
    },
    './panel-data': panelData,
})

function deferred() {
    let resolve
    let reject
    const promise = new Promise((done, fail) => {
        resolve = done
        reject = fail
    })
    return { promise, resolve, reject }
}

function fakeTimers() {
    const timers = new Map()
    let next = 1
    return {
        pending: () => timers.size,
        setTimer(callback, delayMs) {
            const handle = next++
            timers.set(handle, { callback, delayMs })
            return handle
        },
        clearTimer(handle) {
            timers.delete(handle)
        },
        async fire() {
            const [[handle, { callback }]] = [...timers]
            timers.delete(handle)
            callback()
            await settle()
        },
        delays: () => [...timers.values()].map(({ delayMs }) => delayMs),
    }
}

const settle = () => new Promise((resolve) => setImmediate(resolve))

function createSession(overrides = {}) {
    const timers = fakeTimers()
    const loads = []
    const published = []
    let clock = 1000
    const session = details.createDetailsSession({
        load: async (nodeId, signal) => {
            const request = { nodeId, signal }
            loads.push(request)
            return overrides.load ? overrides.load(request) : { nodeId, status: 'ready' }
        },
        publish: (value) => published.push(plain(value)),
        intervalMs: 3000,
        now: () => clock,
        setTimer: timers.setTimer,
        clearTimer: timers.clearTimer,
    })
    return { session, timers, loads, published, tick: (ms) => (clock += ms) }
}

test('opening a card reads once, publishes and schedules the next read', async () => {
    const { session, timers, loads, published } = createSession()
    session.open('node-a')
    await settle()
    assert.equal(loads.length, 1)
    assert.deepEqual(published, [{ nodeId: 'node-a', status: 'ready' }])
    assert.deepEqual(timers.delays(), [3000])
    assert.equal(session.activeNode(), 'node-a')
})

test('the open card keeps refreshing at the interval', async () => {
    const { session, timers, loads } = createSession()
    session.open('node-a')
    await settle()
    await timers.fire()
    await timers.fire()
    assert.equal(loads.length, 3)
    session.stop()
})

test('closing the card aborts the request and cancels the timer so no further requests are made', async () => {
    const pending = deferred()
    const { session, timers, loads, published } = createSession({ load: () => pending.promise })
    session.open('node-a')
    await settle()
    session.open(null)
    assert.equal(loads[0].signal.aborted, true)
    pending.resolve({ nodeId: 'node-a', status: 'ready' })
    await settle()
    assert.deepEqual(published, [])
    assert.equal(timers.pending(), 0)
    assert.equal(session.activeNode(), null)
})

test('stopping while idle between reads cancels the scheduled read', async () => {
    const { session, timers, loads } = createSession()
    session.open('node-a')
    await settle()
    session.stop()
    assert.equal(timers.pending(), 0)
    assert.equal(loads[0].signal.aborted, true)
    session.stop()
    assert.equal(loads.length, 1)
})

test('opening another card aborts the previous request and drops its result', async () => {
    const first = deferred()
    const { session, loads, published } = createSession({
        load: ({ nodeId }) => (nodeId === 'node-a' ? first.promise : { nodeId, status: 'ready' }),
    })
    session.open('node-a')
    await settle()
    session.open('node-b')
    await settle()
    first.resolve({ nodeId: 'node-a', status: 'ready' })
    await settle()
    assert.equal(loads[0].signal.aborted, true)
    assert.deepEqual(
        published.map(({ nodeId }) => nodeId),
        ['node-b'],
    )
})

test('a failing read publishes an unavailable state and the card keeps trying', async () => {
    let attempts = 0
    const { session, timers, published } = createSession({
        load: ({ nodeId }) => {
            attempts++
            if (attempts === 1) throw new Error('network down')
            return { nodeId, status: 'ready' }
        },
    })
    session.open('node-a')
    await settle()
    assert.equal(published[0].status, 'unavailable')
    await timers.fire()
    assert.equal(published[1].status, 'ready')
})

test('an action marks the card busy, then refreshes and shows the outcome', async () => {
    const action = deferred()
    const { session, loads, published } = createSession()
    session.open('node-a')
    await settle()
    const running = session.run('node-a', () => action.promise)
    await settle()
    assert.equal(published.at(-1).busy, true)
    action.resolve({ tone: 'info', text: 'Done.' })
    await running
    assert.equal(loads.length, 2)
    const last = published.at(-1)
    assert.notEqual(last.busy, true)
    assert.deepEqual(last.notice, { tone: 'info', text: 'Done.' })
})

test('a failing action reports its message as an error notice', async () => {
    const { session, published } = createSession()
    session.open('node-a')
    await settle()
    await session.run('node-a', () => Promise.reject(new Error('Process is gone.')))
    assert.deepEqual(published.at(-1).notice, { tone: 'error', text: 'Process is gone.' })
})

test('the outcome disappears after a while', async () => {
    const { session, timers, published, tick } = createSession()
    session.open('node-a')
    await settle()
    await session.run('node-a', async () => ({ tone: 'info', text: 'Done.' }))
    tick(workspaceNoticeMs())
    await timers.fire()
    assert.equal('notice' in published.at(-1), false)
})

function workspaceNoticeMs() {
    return details.PANEL_NOTICE_MS + 1
}

test('actions for a card that is not open or while another action runs are ignored', async () => {
    const action = deferred()
    const { session } = createSession()
    let started = 0
    await session.run('node-a', async () => {
        started++
        return { tone: 'info', text: 'x' }
    })
    session.open('node-a')
    await settle()
    await session.run('node-b', async () => {
        started++
        return { tone: 'info', text: 'x' }
    })
    const first = session.run('node-a', () => action.promise)
    await session.run('node-a', async () => {
        started++
        return { tone: 'info', text: 'x' }
    })
    action.resolve({ tone: 'info', text: 'ok' })
    await first
    assert.equal(started, 0)
})

test('closing the card while an action runs publishes nothing afterwards', async () => {
    const action = deferred()
    const { session, published } = createSession()
    session.open('node-a')
    await settle()
    const running = session.run('node-a', () => action.promise)
    await settle()
    const before = published.length
    session.open(null)
    action.resolve({ tone: 'info', text: 'late' })
    await running
    assert.equal(published.length, before)
})

const node = (overrides = {}) => ({
    id: 'node-a',
    name: 'Alpha',
    status: 'Live',
    favorite: false,
    sampleAt: null,
    values: {},
    taskManager: true,
    ...overrides,
})
const ref = (overrides = {}) => ({ id: 'node-a', local: false, ...overrides })
const policy = (overrides = {}) => ({ signedIn: true, workloadControl: true, ...overrides })
const abort = () => new AbortController().signal

const process = (pid, name, cpu, memory, canQuit = true) => ({ pid, started: `s${pid}`, name, cpu, memory, canQuit })
const marker = (id, name, running) => ({
    key: `${id}.present`,
    label: name,
    group: 'workload',
    unit: '',
    value: running,
})

function sample(overrides = {}) {
    return {
        at: 'fresh',
        metrics: [
            { key: 'temperature.cpu', label: 'CPU', group: 'temperature', unit: '°C', value: 66 },
            { key: 'network.download', label: 'Download', group: 'network', unit: 'B/s', value: 2048 },
            { key: 'network.upload', label: 'Upload', group: 'network', unit: 'B/s', value: 512 },
            marker(dockerId, 'database', 0),
            marker(otherId, 'cache', 1),
        ],
        ...overrides,
    }
}

function backend(overrides = {}) {
    const calls = []
    const record =
        (name, result) =>
        async (...args) => {
            calls.push(name)
            const value = typeof result === 'function' ? result(...args) : result
            return value
        }
    return {
        calls,
        sample: record('sample', sample()),
        tasks: record('tasks', {
            available: true,
            job: null,
            processes: [
                process(1, 'idle', 1, 900),
                process(2, 'busy', 80, 100),
                process(3, 'mid', 30, 500),
                process(4, 'high-memory', 5, 4000),
                process(5, 'small', 6, 1, false),
            ],
        }),
        workloadActions: record('workloadActions', { available: true, job: null }),
        forceQuit: record('forceQuit', undefined),
        restart: record('restart', undefined),
        ...overrides,
    }
}

const load = (input) =>
    nodeDetails.loadNodeDetails({
        node: node(),
        ref: ref(),
        policy: policy(),
        backend: backend(),
        signal: abort(),
        ...input,
    })

test('an offline node is answered without a single request', async () => {
    const fake = backend()
    const offline = plain(await load({ node: node({ status: 'Offline' }), backend: fake }))
    assert.equal(offline.status, 'offline')
    assert.match(offline.message, /offline/)
    assert.deepEqual(fake.calls, [])
    const waiting = plain(await load({ node: node({ status: 'Paired' }), backend: fake }))
    assert.match(waiting.message, /first report/)
    const stopped = plain(await load({ node: node({ status: 'Paired' }), ref: ref({ local: true }), backend: fake }))
    assert.match(stopped.message, /Local collection/)
    assert.deepEqual(fake.calls, [])
})

test('a live node shows the top three processes by CPU and by memory', async () => {
    const result = plain(await load())
    assert.equal(result.status, 'ready')
    assert.deepEqual(
        result.processes.byCpu.map(({ name }) => name),
        ['busy', 'mid', 'small'],
    )
    assert.deepEqual(
        result.processes.byMemory.map(({ name }) => name),
        ['high-memory', 'idle', 'mid'],
    )
    assert.equal(result.processes.byCpu[2].canQuit, false)
})

test('temperature and network rates come from the fresh sample', async () => {
    const result = plain(await load())
    assert.equal(result.temperature, 66)
    assert.equal(result.download, 2048)
    assert.equal(result.upload, 512)
})

test('workloads report the state, the failed containers and whether they can be restarted', async () => {
    const result = plain(await load())
    assert.deepEqual(result.workloads, {
        total: 2,
        running: 1,
        failed: [{ id: dockerId, name: 'database', canRestart: true }],
    })
})

test('a failed Kubernetes pod without control cannot be restarted and no availability probe is made for it', async () => {
    const fake = backend({
        sample: async () => sample({ metrics: [marker(kubeId, 'pod', 0)] }),
    })
    const result = plain(await load({ backend: fake }))
    assert.deepEqual(result.workloads.failed, [{ id: kubeId, name: 'pod', canRestart: false }])
    assert.equal(fake.calls.includes('workloadActions'), false)
})

test('Task Manager capability, availability and failures become reasons instead of errors', async () => {
    const unsupported = plain(await load({ node: node({ taskManager: false }) }))
    assert.deepEqual(unsupported.processes.byCpu, [])
    assert.match(unsupported.processes.reason, /not available/)

    const unavailable = plain(
        await load({ backend: backend({ tasks: async () => ({ available: false, job: null, processes: [] }) }) }),
    )
    assert.match(unavailable.processes.reason, /not available/)

    const failed = plain(
        await load({
            backend: backend({
                tasks: async () => {
                    throw new Error('x')
                },
            }),
        }),
    )
    assert.equal(failed.processes.reason, 'Could not load processes.')
    assert.equal(failed.status, 'ready')
})

test('a running task or workload job marks the card busy', async () => {
    const tasksBusy = plain(
        await load({
            backend: backend({ tasks: async () => ({ available: true, job: { status: 'queued' }, processes: [] }) }),
        }),
    )
    assert.equal(tasksBusy.busy, true)
    const workloadBusy = plain(
        await load({
            backend: backend({ workloadActions: async () => ({ available: true, job: { status: 'sent' } }) }),
        }),
    )
    assert.equal(workloadBusy.busy, true)
})

test('workload controls that are disabled or unavailable give a reason and make no availability request', async () => {
    const signedOut = backend()
    const loggedOut = plain(
        await load({ policy: policy({ signedIn: false, workloadControl: false }), backend: signedOut }),
    )
    assert.equal(loggedOut.workloads.reason, 'Log in to use this feature.')
    const local = backend()
    const disabled = plain(
        await load({ ref: ref({ local: true }), policy: policy({ workloadControl: false }), backend: local }),
    )
    assert.match(disabled.workloads.reason, /Settings/)
    assert.equal(signedOut.calls.includes('workloadActions') || local.calls.includes('workloadActions'), false)

    const unavailable = plain(
        await load({ backend: backend({ workloadActions: async () => ({ available: false, job: null }) }) }),
    )
    assert.match(unavailable.workloads.reason, /unavailable/)
    const broken = plain(
        await load({
            backend: backend({
                workloadActions: async () => {
                    throw new Error('x')
                },
            }),
        }),
    )
    assert.equal(broken.workloads.reason, 'Could not check workload controls.')
})

test('stale or missing samples hide readings and workloads with a reason', async () => {
    const stale = plain(await load({ backend: backend({ sample: async () => sample({ at: 'old' }) }) }))
    assert.equal(stale.temperature, null)
    assert.equal(stale.download, null)
    assert.equal(stale.workloads.reason, 'Readings are stale.')
    const missing = plain(await load({ backend: backend({ sample: async () => Promise.reject(new Error('x')) }) }))
    assert.equal(missing.workloads.reason, 'Could not load workloads.')
    assert.equal(missing.status, 'ready')
})

test('Kill checks the process again and then uses the force quit transport', async () => {
    const fake = backend()
    const notice = plain(
        await nodeDetails.forceQuitProcess({
            ref: ref(),
            node: node(),
            pid: 2,
            started: 's2',
            backend: fake,
            policy: policy(),
        }),
    )
    assert.deepEqual(notice, { tone: 'info', text: 'Force quit request sent.' })
    assert.deepEqual(fake.calls, ['tasks', 'forceQuit'])
})

test('Kill refuses vanished, protected, busy and unsupported targets without calling the transport', async () => {
    const attempt = (input) =>
        nodeDetails.forceQuitProcess({
            ref: ref(),
            node: node(),
            pid: 2,
            started: 's2',
            backend: backend(),
            policy: policy(),
            ...input,
        })
    await assert.rejects(attempt({ pid: 99, started: 'x' }), /no longer running/)
    await assert.rejects(attempt({ pid: 5, started: 's5' }), /cannot be force quit/)
    await assert.rejects(attempt({ node: node({ taskManager: false }) }), /not available/)
    await assert.rejects(attempt({ node: node({ status: 'Offline' }) }), /not available/)
    await assert.rejects(attempt({ policy: policy({ signedIn: false }) }), /Log in/)
    const busy = backend({
        tasks: async () => ({ available: true, job: { status: 'sent' }, processes: [process(2, 'busy', 1, 1)] }),
    })
    await assert.rejects(attempt({ backend: busy }), /in progress/)
    assert.equal(busy.calls.includes('forceQuit'), false)
})

test('This machine can be force quit without a workspace login', async () => {
    const fake = backend()
    await nodeDetails.forceQuitProcess({
        ref: ref({ local: true }),
        node: node(),
        pid: 2,
        started: 's2',
        backend: fake,
        policy: policy({ signedIn: false }),
    })
    assert.deepEqual(fake.calls, ['tasks', 'forceQuit'])
})

test('Restart verifies the workload and the controls before it submits the request', async () => {
    const fake = backend()
    const notice = plain(
        await nodeDetails.restartWorkload({
            ref: ref(),
            node: node(),
            target: dockerId,
            backend: fake,
            policy: policy(),
        }),
    )
    assert.deepEqual(notice, { tone: 'info', text: 'Restart request sent.' })
    assert.deepEqual(fake.calls, ['sample', 'workloadActions', 'restart'])
})

test('Restart refuses unknown, unsupported, unavailable and busy targets without calling the transport', async () => {
    const attempt = (input) =>
        nodeDetails.restartWorkload({
            ref: ref(),
            node: node(),
            target: dockerId,
            backend: backend(),
            policy: policy(),
            ...input,
        })
    await assert.rejects(attempt({ target: 'workload.docker.ffffffffffff' }), /no longer available/)
    await assert.rejects(
        attempt({
            target: kubeId,
            backend: backend({ sample: async () => sample({ metrics: [marker(kubeId, 'pod', 0)] }) }),
        }),
        /cannot be restarted/,
    )
    await assert.rejects(
        attempt({ backend: backend({ workloadActions: async () => ({ available: false, job: null }) }) }),
        /unavailable/,
    )
    const busy = backend({ workloadActions: async () => ({ available: true, job: { status: 'queued' } }) })
    await assert.rejects(attempt({ backend: busy }), /in progress/)
    assert.equal(busy.calls.includes('restart'), false)
    await assert.rejects(attempt({ policy: policy({ signedIn: false, workloadControl: false }) }), /Log in/)
    await assert.rejects(attempt({ node: node({ status: 'Offline' }) }), /offline/)
    await assert.rejects(attempt({ ref: ref({ local: true }), policy: policy({ workloadControl: false }) }), /Settings/)
})
