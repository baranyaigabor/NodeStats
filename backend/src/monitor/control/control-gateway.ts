import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { HttpAdapterHost } from '@nestjs/core'
import { Injectable, Logger, Optional, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common'
import { WebSocketServer, type WebSocket } from 'ws'
import {
    CONTROL_MAX_MESSAGE_BYTES,
    CONTROL_SUBPROTOCOL,
    ControlCloseCode,
    MONITOR_CONTROL_PATH,
} from '@fullstack-starter/shared'
import { AgentConnection } from './agent-connection.js'
import { AgentReports } from './agent-reports.js'
import { AgentSession } from './agent-session.js'
import { AttemptLimiter } from './attempt-limiter.js'
import { CommandDispatcher } from './command-dispatcher.js'
import { ConnectionRegistry } from './connection-registry.js'
import { LogStreamHub } from './log-stream-hub.js'
import {
    ATTEMPT_WINDOW_MS,
    CONNECTION_RETRY_AFTER_SECONDS,
    HELLO_TIMEOUT_MS,
    MAX_ATTEMPTS_PER_WINDOW,
    MAX_CONTROL_CONNECTIONS,
    MAX_PENDING_HANDSHAKES,
    MAX_TRACKED_CREDENTIALS,
    SHUTDOWN_GRACE_MS,
} from './control.constants.js'
import { nodeCredentialHash } from '../credential.js'
import { NodeControlStore, type NodeIdentity } from './node-control-store.js'

const REASONS: Record<number, string> = {
    401: 'Unauthorized',
    429: 'Too Many Requests',
    500: 'Internal Server Error',
    503: 'Service Unavailable',
}

const GOING_AWAY_CLOSE_CODE = 1001

function whenClosed(socket: WebSocket): Promise<void> {
    return new Promise((resolve) => {
        if (socket.readyState === socket.CLOSED) resolve()
        else socket.once('close', () => resolve())
    })
}

function requestPath(request: IncomingMessage): string {
    return new URL(request.url ?? '/', 'http://localhost').pathname
}

function refuse(socket: Duplex, status: number, headers: Record<string, string | number> = {}): void {
    const extra = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`)
    socket.end(
        `HTTP/1.1 ${status} ${REASONS[status]}\r\n${extra.join('')}Connection: close\r\nContent-Length: 0\r\n\r\n`,
    )
}

/**
 * Accepts the agent initiated WebSocket connections of the control channel. It listens on the HTTP server's
 * `upgrade` event for `/api/monitor/control`, authenticates the node credential before any socket exists,
 * enforces the connection limits and hands every accepted socket to its own protocol session.
 */
@Injectable()
export class ControlGateway implements OnApplicationBootstrap, OnModuleDestroy {
    private readonly logger = new Logger(ControlGateway.name)
    private readonly attempts = new AttemptLimiter(MAX_ATTEMPTS_PER_WINDOW, ATTEMPT_WINDOW_MS, MAX_TRACKED_CREDENTIALS)
    private readonly sockets = new WebSocketServer({
        noServer: true,
        maxPayload: CONTROL_MAX_MESSAGE_BYTES,
        perMessageDeflate: false,
        handleProtocols: (offered) => (offered.has(CONTROL_SUBPROTOCOL) ? CONTROL_SUBPROTOCOL : false),
    })
    private readonly cleanups = new Set<Promise<void>>()
    private server?: Server
    private handshakes = 0

    constructor(
        private readonly adapterHost: HttpAdapterHost,
        private readonly nodes: NodeControlStore,
        private readonly registry: ConnectionRegistry,
        private readonly reports: AgentReports,
        private readonly dispatcher: CommandDispatcher,
        @Optional() private readonly logStreams?: LogStreamHub,
    ) {}

    onApplicationBootstrap(): void {
        this.attach(this.adapterHost.httpAdapter.getHttpServer() as Server)
    }

    /**
     * Stops accepting upgrades, asks every agent to close, terminates stragglers after the grace period and
     * waits until the presence of every disconnected node is cleaned up.
     */
    async onModuleDestroy(): Promise<void> {
        this.server?.off('upgrade', this.onUpgrade)
        const open = [...this.sockets.clients]
        for (const socket of open) socket.close(GOING_AWAY_CLOSE_CODE, 'Server is shutting down')
        const forced = setTimeout(() => open.forEach((socket) => socket.terminate()), SHUTDOWN_GRACE_MS)
        await Promise.all(open.map(whenClosed))
        clearTimeout(forced)
        await Promise.allSettled([...this.cleanups])
        this.sockets.close()
    }

    /** Starts serving the control endpoint on an HTTP server. */
    attach(server: Server): void {
        this.server = server
        server.on('upgrade', this.onUpgrade)
    }

    private readonly onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
        if (requestPath(request) === MONITOR_CONTROL_PATH) {
            void this.accept(request, socket, head)
        } else if (this.server && this.server.listenerCount('upgrade') <= 1) {
            socket.destroy()
        }
    }

    private async accept(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
        socket.on('error', () => undefined)
        if (
            this.handshakes >= MAX_PENDING_HANDSHAKES ||
            this.registry.size + this.handshakes >= MAX_CONTROL_CONNECTIONS
        ) {
            refuse(socket, 503, { 'Retry-After': CONNECTION_RETRY_AFTER_SECONDS })
            return
        }
        this.handshakes += 1
        try {
            const identity = await this.authenticate(request)
            if (identity === 'throttled') refuse(socket, 429, { 'Retry-After': CONNECTION_RETRY_AFTER_SECONDS })
            else if (!identity) refuse(socket, 401, { 'WWW-Authenticate': 'Bearer' })
            else this.sockets.handleUpgrade(request, socket, head, (ws) => this.open(ws, identity))
        } catch (error) {
            this.logger.warn(`Control handshake failed: ${error instanceof Error ? error.message : 'unknown error'}`)
            refuse(socket, 500)
        } finally {
            this.handshakes -= 1
        }
    }

    private async authenticate(request: IncomingMessage): Promise<NodeIdentity | 'throttled' | undefined> {
        const tokenHash = nodeCredentialHash(request.headers.authorization)
        if (!tokenHash) return undefined
        if (!this.attempts.allow(tokenHash)) return 'throttled'
        return this.nodes.authenticate(tokenHash)
    }

    private open(socket: WebSocket, identity: NodeIdentity): void {
        const connection = new AgentConnection(socket, identity)
        const session = new AgentSession(connection, this.reports, {
            onReady: (ready) => this.ready(ready),
            logs: this.logStreams,
        })
        const helloTimer = setTimeout(() => {
            if (!session.isReady) connection.close(ControlCloseCode.helloTimeout, 'hello was not received in time')
        }, HELLO_TIMEOUT_MS).unref()
        socket.on('message', (data, isBinary) => session.receive(data, isBinary))
        socket.on('error', (error) => this.logger.debug(`Control socket error: ${error.message}`))
        socket.on('close', () => {
            clearTimeout(helloTimer)
            const cleanup = this.closed(connection)
            this.cleanups.add(cleanup)
            void cleanup.finally(() => this.cleanups.delete(cleanup))
        })
    }

    private async ready(connection: AgentConnection): Promise<void> {
        if (!connection.isOpen) return
        const previous = this.registry.attach(connection)
        previous?.close(ControlCloseCode.replaced, 'Replaced by a newer connection')
        const stamp = new Date()
        connection.presenceStamp = stamp
        await this.nodes.markConnected(connection.identity.nodeId, stamp)
        await this.dispatcher.deliver(connection)
    }

    private async closed(connection: AgentConnection): Promise<void> {
        try {
            this.logStreams?.closed(connection)
            if (!this.registry.detach(connection)) return
            if (connection.presenceStamp)
                await this.nodes.clearPresence(connection.identity.nodeId, connection.presenceStamp)
            await this.dispatcher.releaseUnacknowledged(connection.identity.nodeId)
        } catch (error) {
            this.logger.warn(`Connection cleanup failed: ${error instanceof Error ? error.message : 'unknown error'}`)
        }
    }
}
