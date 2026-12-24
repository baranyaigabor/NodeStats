import { createHash } from 'node:crypto'
import WebSocket from 'ws'

/** Subprotocol offered by agents that speak version 1 of the control protocol. */
export const CONTROL_SUBPROTOCOL = 'nodestats.control.v1'

const DEFAULT_WAIT_MS = 4000

/**
 * Builds a valid version 1 capability report, as an agent would send it in `hello` or `capabilities`.
 * Every capability is enabled and every engine is available unless `overrides` says otherwise.
 *
 * @param {object} [overrides] Top level fields to replace, `policy` and `engines` are merged.
 * @returns {object} A capability report.
 */
export function capabilityReport(overrides = {}) {
    const { policy, engines, ...rest } = overrides
    const allowed = {
        taskManagement: true,
        workloadManagement: true,
        dockerControl: true,
        kubernetesControl: true,
        processKill: true,
        logRead: true,
        benchmark: false,
        stress: false,
        updater: false,
        cleanup: false,
        serviceControl: false,
        remoteExec: false,
    }
    return {
        version: 1,
        agentVersion: '9.9.9-test',
        policyRevision: createHash('sha256').update(JSON.stringify({ policy, engines })).digest('hex'),
        readOnly: false,
        policy: { ...allowed, ...policy },
        engines: { docker: 'available', kubernetes: 'available', processes: 'available', ...engines },
        reportedAt: new Date().toISOString(),
        ...rest,
    }
}

/**
 * A small agent side implementation of the control protocol for tests. The future Rust client can be checked
 * against the server with the same message sequence.
 */
export class ControlTestClient {
    /**
     * Opens a connection and resolves once the WebSocket handshake succeeded.
     *
     * @param {object} options Connection options.
     * @param {string} options.url WebSocket URL of the control endpoint.
     * @param {string} [options.token] Node credential sent as bearer token.
     * @param {boolean} [options.subprotocol] Whether to offer the version 1 subprotocol.
     * @returns {Promise<ControlTestClient>} The connected client.
     */
    static connect({ url, token, subprotocol = true }) {
        return new Promise((resolve, reject) => {
            const socket = new WebSocket(url, subprotocol ? [CONTROL_SUBPROTOCOL] : [], {
                headers: token ? { Authorization: `Bearer ${token}` } : {},
            })
            socket.once('unexpected-response', (_request, response) => {
                reject(
                    Object.assign(new Error(`Handshake refused with ${response.statusCode}`), {
                        status: response.statusCode,
                    }),
                )
                response.resume()
            })
            socket.once('error', reject)
            socket.once('open', () => resolve(new ControlTestClient(socket)))
        })
    }

    /**
     * Attempts a connection that the server is expected to refuse.
     *
     * @param {object} options Same options as {@link ControlTestClient.connect}.
     * @returns {Promise<number>} The HTTP status of the refusal.
     */
    static async refused(options) {
        try {
            await ControlTestClient.connect(options)
        } catch (error) {
            if (error.status) return error.status
            throw error
        }
        throw new Error('The connection was accepted')
    }

    /** @param {WebSocket} socket An open socket. */
    constructor(socket) {
        this.socket = socket
        this.inbox = []
        this.waiters = []
        this.closeEvent = new Promise((resolve) =>
            socket.once('close', (code, reason) => resolve({ code, reason: reason.toString() })),
        )
        socket.on('error', () => undefined)
        socket.on('message', (data) => this.#receive(JSON.parse(data.toString())))
    }

    get protocol() {
        return this.socket.protocol
    }

    #receive(message) {
        const waiter = this.waiters.find(({ predicate }) => predicate(message))
        if (!waiter) return void this.inbox.push(message)
        this.waiters.splice(this.waiters.indexOf(waiter), 1)
        waiter.resolve(message)
    }

    /**
     * Waits for the next message that satisfies the predicate. Earlier unread messages are considered first.
     *
     * @param {(message: object) => boolean} predicate Selects the wanted message.
     * @param {number} [timeoutMs] How long to wait.
     * @returns {Promise<object>} The message.
     */
    next(predicate, timeoutMs = DEFAULT_WAIT_MS) {
        const index = this.inbox.findIndex(predicate)
        if (index >= 0) return Promise.resolve(this.inbox.splice(index, 1)[0])
        return new Promise((resolve, reject) => {
            const waiter = { predicate, resolve }
            const timer = setTimeout(() => {
                this.waiters.splice(this.waiters.indexOf(waiter), 1)
                reject(new Error('Timed out waiting for a message'))
            }, timeoutMs)
            waiter.resolve = (message) => {
                clearTimeout(timer)
                resolve(message)
            }
            this.waiters.push(waiter)
        })
    }

    /**
     * Waits for the next message of one type.
     *
     * @param {string} type The message type.
     * @param {number} [timeoutMs] How long to wait.
     * @returns {Promise<object>} The message.
     */
    nextOfType(type, timeoutMs) {
        return this.next((message) => message.type === type, timeoutMs)
    }

    /**
     * Resolves true when no message of the type arrives within the window, false when one does.
     *
     * @param {string} type The message type.
     * @param {number} [windowMs] How long to listen.
     * @returns {Promise<boolean>} Whether the window stayed quiet.
     */
    async quietFor(type, windowMs = 600) {
        try {
            await this.nextOfType(type, windowMs)
            return false
        } catch {
            return true
        }
    }

    /** @param {object} message A message without the envelope fields. */
    send(message) {
        this.socket.send(JSON.stringify({ v: 1, ...message }))
    }

    /** @param {string | Buffer} data A raw frame, sent unchanged. */
    sendRaw(data) {
        this.socket.send(data)
    }

    /**
     * Sends `hello`.
     *
     * @param {object} [options] Hello fields.
     * @param {object} [options.capabilities] A capability report.
     * @param {{ inflight?: string[], unconfirmed?: string[] }} [options.resume] Commands still held by the agent.
     * @param {string[]} [options.features] Optional protocol features the agent implements, such as `logStream.v1`.
     * @returns {Promise<object>} The `welcome` message.
     */
    async hello({ capabilities, resume, features } = {}) {
        this.send({
            type: 'hello',
            agentVersion: '9.9.9-test',
            ...(capabilities ? { capabilities } : {}),
            ...(resume ? { resume } : {}),
            ...(features ? { features } : {}),
        })
        return this.nextOfType('welcome')
    }

    /** @param {string} commandId The command to acknowledge. @param {'accepted' | 'running'} status The receipt. */
    ack(commandId, status) {
        this.send({ type: 'ack', commandId, status })
    }

    /** @param {string} commandId The finished command. @param {string} status The outcome. @param {object} [extra] Further result fields. */
    result(commandId, status, extra = {}) {
        this.send({ type: 'result', commandId, status, ...extra })
    }

    /**
     * Sends lines of a log stream.
     *
     * @param {string} streamId The stream the server opened with `logSubscribe`.
     * @param {object[]} records The lines.
     * @param {{ count: number, source?: string }} [dropped] Lines the agent skipped before this chunk.
     */
    logChunk(streamId, records, dropped) {
        this.send({ type: 'logChunk', streamId, records, ...(dropped ? { dropped } : {}) })
    }

    /**
     * Ends a log stream from the agent side.
     *
     * @param {string} streamId The stream.
     * @param {string} reason Why the agent ends it.
     * @param {string} [message] A short explanation.
     */
    logEnd(streamId, reason, message) {
        this.send({ type: 'logEnd', streamId, reason, ...(message ? { message } : {}) })
    }

    /** Resolves with the close code and reason once the server or the client closed the socket. */
    closed() {
        return this.closeEvent
    }

    close() {
        this.socket.close()
        return this.closeEvent
    }
}
