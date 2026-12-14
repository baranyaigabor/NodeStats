import { createServer } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { LOG_STREAM_FEATURE, MonitorSampleSchema } from '@fullstack-starter/shared'
import { MonitorService } from '../../dist/monitor/monitor.service.js'
import { NodeQuota } from '../../dist/monitor/node-quota.js'
import { ControlTestClient, capabilityReport } from '../support/control-client.mjs'
import { createControlStack } from '../support/control-stack.mjs'

/** Loopback port inside the range reserved for this work package. */
export const CONTROL_TEST_PORT = Number(process.env.CONTROL_TEST_PORT ?? 41420)

/** A process the Task Manager reports and that can be force quit. */
export const PROCESS = { pid: 4242, started: '1700000000', name: 'Example app', cpu: 1, memory: 1024, canQuit: true }

/** The arguments that select {@link PROCESS} for a force quit. */
export const PROCESS_TARGET = { pid: PROCESS.pid, started: PROCESS.started }

/** A Docker engine that offers start, stop and restart. */
export const RUNTIME_TARGET = 'workload.docker.1234abcd5678'

/** A workload inventory entry that offers every operation including logs. */
export const LOGS_TARGET = 'workload.docker.012345abcdef'

const engineMetrics = [
    { key: 'cpu.usage', label: 'CPU', group: 'cpu', unit: '%', value: 5 },
    { key: RUNTIME_TARGET + '.present', label: 'Docker', group: 'system', unit: '', value: 1, scope: 'Docker runtime' },
    { key: RUNTIME_TARGET + '.control', label: 'Controls', group: 'system', unit: '', value: 1 },
    {
        key: LOGS_TARGET + '.present',
        label: 'Web',
        group: 'system',
        unit: '',
        value: 1,
        scope: 'Workload inventory',
    },
]

/**
 * Finds the HTTP refusal an operation fails with.
 *
 * @param {Promise<unknown>} operation The operation that must be refused.
 * @returns {Promise<{ status: number, code?: string, message: string }>} Status, stable code and message.
 */
export async function refusal(operation) {
    try {
        await operation
    } catch (error) {
        return { status: error.getStatus(), ...error.getResponse() }
    }
    throw new Error('The operation was not refused')
}

/**
 * Polls until the condition holds.
 *
 * @param {() => Promise<boolean> | boolean} condition What to wait for.
 * @param {number} [timeoutMs] How long to wait.
 * @returns {Promise<void>} Resolves once the condition holds.
 */
export async function until(condition, timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs
    while (!(await condition())) {
        if (Date.now() > deadline) throw new Error('Condition was not met in time')
        await sleep(20)
    }
}

/** Everything the control channel checks need: paired nodes, agents on real sockets, ingest and the stack. */
export class ControlHarness {
    constructor({ pool, user, otherUser, logPolicy }) {
        this.pool = pool
        this.user = user
        this.otherUser = otherUser
        this.stack = createControlStack(pool, { logPolicy })
        this.monitor = new MonitorService({ pool }, new NodeQuota({ pool }), this.stack.commands, this.stack.sections)
        this.server = createServer()
        this.url = `ws://127.0.0.1:${CONTROL_TEST_PORT}/api/monitor/control`
        this.clients = []
        this.clock = Date.now()
        this.pairings = 0
    }

    async start() {
        this.stack.logStreams.onModuleInit()
        this.stack.gateway.attach(this.server)
        await new Promise((resolve) => this.server.listen(CONTROL_TEST_PORT, '127.0.0.1', resolve))
    }

    async shutdown() {
        this.stack.logStreams.onModuleDestroy()
        await this.stack.gateway.onModuleDestroy()
        for (const client of this.clients) client.socket.terminate()
        await new Promise((resolve) => this.server.close(resolve))
    }

    /**
     * Pairs a new node with an account.
     *
     * @param {string} owner The account.
     * @returns {Promise<{ nodeId: string, token: string }>} The node and its credential.
     */
    async pair(owner) {
        this.pairings += 1
        const pairing = await this.monitor.start({ name: 'agent ' + this.pairings, platform: 'linux' })
        const { nodeId } = await this.monitor.approve(owner, pairing.code)
        const { token } = await this.monitor.poll(pairing.secret)
        return { nodeId, token }
    }

    /**
     * Sends one HTTP sample as the agent of the node would.
     *
     * @param {{ token: string }} node The node.
     * @param {object} [extra] Further sample fields such as `tasks`, `workloadControl` or `capabilities`. The
     * sample passes the same schema as the HTTP endpoint applies.
     * @returns {Promise<object>} The ingest response.
     */
    ingest(node, extra = {}) {
        this.clock = Math.max(this.clock + 20, Date.now())
        const sample = MonitorSampleSchema.parse({
            at: new Date(this.clock).toISOString(),
            metrics: engineMetrics,
            ...extra,
        })
        return this.monitor.ingest('Bearer ' + node.token, sample)
    }

    /**
     * Sends a sample that makes the process and the workloads eligible for commands.
     *
     * @param {{ token: string }} node The node.
     * @param {object} [extra] Further sample fields.
     * @returns {Promise<object>} The ingest response.
     */
    report(node, extra = {}) {
        return this.ingest(node, { tasks: { processes: [PROCESS] }, workloadControl: {}, ...extra })
    }

    /**
     * Opens an agent connection and says hello. Resolves once the server attached the connection.
     *
     * @param {{ nodeId: string, token: string }} node The node.
     * @param {object} [options] Hello options.
     * @param {object | null} [options.capabilities] The capability report, `null` for an agent without one.
     * @param {object} [options.resume] Commands the agent still holds.
     * @param {string[] | null} [options.features] Protocol features the agent lists, `null` for an agent that sends none.
     * @returns {Promise<ControlTestClient>} The connected agent.
     */
    async connect(node, { capabilities = capabilityReport(), resume, features = [LOG_STREAM_FEATURE] } = {}) {
        const client = await ControlTestClient.connect({ url: this.url, token: node.token })
        this.clients.push(client)
        client.welcome = await client.hello({ ...(capabilities ? { capabilities } : {}), resume, features })
        await until(() => this.stack.registry.get(node.nodeId)?.id === client.welcome.connectionId)
        return client
    }

    /**
     * Reads the stored state of one command straight from the database.
     *
     * @param {string} commandId The command.
     * @returns {Promise<object>} The row.
     */
    async row(commandId) {
        const { rows } = await this.pool.query('SELECT * FROM monitor_command WHERE id = $1', [commandId])
        return rows[0]
    }

    /**
     * Waits until the command reached the state.
     *
     * @param {string} commandId The command.
     * @param {string} state The wanted state.
     * @returns {Promise<void>} Resolves once the row shows the state.
     */
    async untilState(commandId, state) {
        await until(async () => (await this.row(commandId))?.state === state)
    }
}
