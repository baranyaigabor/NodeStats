import { randomUUID } from 'node:crypto'
import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common'
import {
    CONTROL_PROTOCOL_VERSION,
    LOG_STREAM_DEFAULT_TAIL,
    type AgentLogEndMessage,
    type LogChunkMessage,
    type LogStreamEndReason,
    type LogStreamQuery,
    type ServerLogEndMessage,
} from '@fullstack-starter/shared'
import { DatabaseService } from '../../database/database.service.js'
import type { AgentConnection } from '../control/agent-connection.js'
import { missingRefusal, offlineRefusal } from '../control/capability-errors.js'
import { ConnectionRegistry } from '../control/connection-registry.js'
import { LogStreamHub, type LogStreamHandler } from '../control/log-stream-hub.js'
import { NodeControlStore } from '../control/node-control-store.js'
import { admitLogStream, logReadAllowed } from './log-admission.js'
import { logStreamGoneRefusal, logStreamLimitRefusal } from './log-errors.js'
import { LogStream, type LogStreamStats, type LogSubscriber } from './log-stream.js'
import { LOG_STREAM_POLICY, type LogStreamPolicy, agentLimits } from './log-stream-policy.js'
import { TokenBucket } from './token-bucket.js'

/** Most streams, open and recently closed, one process holds at the same time. */
const MAX_STREAMS_TOTAL = 500

/** Reasons the agent is not told about, because the connection is gone or the agent itself ended the stream. */
const SILENT_TO_AGENT: ReadonlySet<LogStreamEndReason> = new Set([
    'nodeOffline',
    'finished',
    'sourceGone',
    'denied',
    'unsupported',
    'error',
    'slowConsumer',
])

/** A browser connection to a stream, which it releases when the browser goes away. */
export type LogSubscription = { streamId: string; unsubscribe: () => void }

/** Everything the manager needs to attach a browser. */
export type LogStreamAttach = {
    userId: string
    nodeId: string
    query: LogStreamQuery
    lastEventId?: number
}

function serverEnd(streamId: string, reason: ServerLogEndMessage['reason']): ServerLogEndMessage {
    return { v: CONTROL_PROTOCOL_VERSION, type: 'logEnd', streamId, reason }
}

/**
 * Owns the log streams of this process: opens them after the permission and limit checks, feeds them from the
 * control channel, closes them when their window ends, when the permission is revoked or when the node goes
 * offline, and lets browsers reconnect to them. A stream lives on the process that holds the agent
 * connection, so a request for a stream this process does not hold is refused instead of guessed.
 */
@Injectable()
export class LogStreamManager implements LogStreamHandler, OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(LogStreamManager.name)
    private readonly streams = new Map<string, LogStream>()
    private readonly accountBudgets = new Map<string, TokenBucket>()
    private readonly validatedAt = new Map<string, number>()
    private timer?: NodeJS.Timeout
    private ticking = false

    constructor(
        private readonly database: DatabaseService,
        private readonly nodes: NodeControlStore,
        private readonly registry: ConnectionRegistry,
        private readonly hub: LogStreamHub,
        @Inject(LOG_STREAM_POLICY) private readonly policy: LogStreamPolicy,
    ) {}

    onModuleInit(): void {
        this.hub.attach(this)
        this.timer = setInterval(() => void this.tick(), this.policy.tickMs).unref()
    }

    onModuleDestroy(): void {
        clearInterval(this.timer)
        this.hub.detach(this)
        this.closeAll('serverShutdown')
    }

    /** The streams currently held, open or waiting to be cleaned up. */
    get size(): number {
        return this.streams.size
    }

    /**
     * Connects a browser to a stream, opening a new stream or resuming a held one.
     *
     * @param request The account, the node, the query and the last event the browser saw.
     * @param subscriber The browser connection.
     * @returns The subscription to release when the browser disconnects.
     * @throws HttpException with a stable `code` when the permission, the agent or a limit refuses the stream.
     */
    async attach(request: LogStreamAttach, subscriber: LogSubscriber): Promise<LogSubscription> {
        const stream = request.query.streamId ? this.resumable(request) : await this.open(request)
        if (stream.subscriberCount >= this.policy.maxSubscribersPerStream) {
            throw logStreamLimitRefusal('This stream already has the largest number of browsers')
        }
        stream.subscribe(subscriber, request.lastEventId)
        return {
            streamId: stream.identity.id,
            unsubscribe: () => stream.unsubscribe(subscriber, Date.now()),
        }
    }

    /**
     * Ends a stream of the account on request of the browser.
     *
     * @param userId The account.
     * @param nodeId The node.
     * @param streamId The stream.
     * @throws NotFoundException when the account has no such stream.
     */
    cancel(userId: string, nodeId: string, streamId: string): void {
        const stream = this.owned(userId, nodeId, streamId)
        if (!stream) throw missingRefusal('Log stream not found')
        this.finish(stream, 'cancelled')
    }

    /**
     * What a stream counted so far.
     *
     * @param userId The account.
     * @param nodeId The node.
     * @param streamId The stream.
     * @returns The counters, or `undefined` when the account has no such stream.
     */
    statsOf(userId: string, nodeId: string, streamId: string): LogStreamStats | undefined {
        return this.owned(userId, nodeId, streamId)?.stats()
    }

    private owned(userId: string, nodeId: string, streamId: string): LogStream | undefined {
        const stream = this.streams.get(streamId)
        return stream && stream.identity.userId === userId && stream.identity.nodeId === nodeId ? stream : undefined
    }

    private resumable(request: LogStreamAttach): LogStream {
        const stream = this.owned(request.userId, request.nodeId, request.query.streamId ?? '')
        if (!stream) throw logStreamGoneRefusal()
        if (request.query.target && request.query.target !== stream.identity.target) throw logStreamGoneRefusal()
        return stream
    }

    private async open(request: LogStreamAttach): Promise<LogStream> {
        const target = request.query.target
        if (!target) throw missingRefusal('Workload host not found')
        const row = await this.nodes.loadForUser(this.database.pool, request.userId, request.nodeId)
        const now = Date.now()
        const connection = admitLogStream(row, target, now, this.registry.get(request.nodeId))
        this.assertRoom(request.userId, request.nodeId)
        const windowMs = Math.min(
            this.policy.maxWindowMs,
            request.query.windowSeconds ? request.query.windowSeconds * 1_000 : this.policy.defaultWindowMs,
        )
        const stream = new LogStream(
            { id: randomUUID(), userId: request.userId, nodeId: request.nodeId, connectionId: connection.id, target },
            { policy: this.policy, takeAccountLine: (at) => this.accountBudget(request.userId, at).take(1, at) },
            now,
            windowMs,
        )
        this.streams.set(stream.identity.id, stream)
        const sent = connection.send({
            v: CONTROL_PROTOCOL_VERSION,
            type: 'logSubscribe',
            streamId: stream.identity.id,
            target,
            tail: request.query.tail ?? LOG_STREAM_DEFAULT_TAIL,
            expiresAt: new Date(stream.windowEndsAt).toISOString(),
            limits: agentLimits(this.policy),
        })
        if (!sent) {
            this.streams.delete(stream.identity.id)
            throw offlineRefusal('The agent is not connected over the control channel')
        }
        return stream
    }

    private assertRoom(userId: string, nodeId: string): void {
        const open = [...this.streams.values()].filter((stream) => !stream.isClosed)
        if (this.streams.size >= MAX_STREAMS_TOTAL) throw logStreamLimitRefusal('The server holds too many log streams')
        if (open.filter((stream) => stream.identity.userId === userId).length >= this.policy.maxStreamsPerAccount) {
            throw logStreamLimitRefusal('This account already has the largest number of open log streams')
        }
        if (open.filter((stream) => stream.identity.nodeId === nodeId).length >= this.policy.maxStreamsPerNode) {
            throw logStreamLimitRefusal('This node already has the largest number of open log streams')
        }
    }

    private accountBudget(userId: string, now: number): TokenBucket {
        const known = this.accountBudgets.get(userId)
        if (known) return known
        const created = new TokenBucket(this.policy.accountLinesPerSecond, this.policy.accountLineBurst, now)
        this.accountBudgets.set(userId, created)
        return created
    }

    chunk(connection: AgentConnection, message: LogChunkMessage): void {
        const stream = this.ofConnection(connection, message.streamId)
        if (!stream || stream.isClosed) {
            connection.send(serverEnd(message.streamId, 'cancelled'))
            return
        }
        stream.ingest(message, Date.now())
    }

    end(connection: AgentConnection, message: AgentLogEndMessage): void {
        const stream = this.ofConnection(connection, message.streamId)
        if (stream) this.finish(stream, message.reason, message.message)
    }

    closed(connection: AgentConnection): void {
        for (const stream of this.streams.values()) {
            if (stream.identity.connectionId === connection.id) this.finish(stream, 'nodeOffline')
        }
    }

    capabilitiesChanged(nodeId: string): void {
        void this.revalidate(nodeId)
    }

    private ofConnection(connection: AgentConnection, streamId: string): LogStream | undefined {
        const stream = this.streams.get(streamId)
        const owned =
            stream?.identity.connectionId === connection.id && stream.identity.nodeId === connection.identity.nodeId
        return owned ? stream : undefined
    }

    /**
     * Ends a stream and, unless the agent caused it or is gone, tells the agent to stop sending.
     *
     * @param stream The stream.
     * @param reason Why it ends.
     * @param message A short explanation for the browser.
     */
    finish(stream: LogStream, reason: LogStreamEndReason, message?: string): void {
        if (stream.isClosed) return
        stream.close(reason, Date.now(), message)
        if (SILENT_TO_AGENT.has(reason)) return
        const connection = this.registry.get(stream.identity.nodeId)
        if (connection?.id === stream.identity.connectionId) {
            connection.send(serverEnd(stream.identity.id, reason as ServerLogEndMessage['reason']))
        }
    }

    private closeAll(reason: LogStreamEndReason): void {
        for (const stream of this.streams.values()) this.finish(stream, reason)
    }

    /**
     * Re-checks the permission of every stream of a node against the stored capability report and ends the
     * streams that are no longer allowed.
     *
     * @param nodeId The node.
     */
    async revalidate(nodeId: string): Promise<void> {
        const open = [...this.streams.values()].filter(
            (stream) => stream.identity.nodeId === nodeId && !stream.isClosed,
        )
        if (open.length === 0) return
        try {
            const row = await this.nodes.load(this.database.pool, nodeId)
            const now = Date.now()
            this.validatedAt.set(nodeId, now)
            for (const stream of open) {
                if (!row) this.finish(stream, 'credentialRevoked')
                else if (!logReadAllowed(row, stream.identity.userId, now)) this.finish(stream, 'permissionRevoked')
            }
        } catch (error) {
            this.logger.warn(`Permission check failed: ${error instanceof Error ? error.message : 'unknown error'}`)
        }
    }

    /**
     * One pass over all streams: merges and publishes lines, ends expired streams, re-checks the permission of
     * the nodes that are due and forgets streams nobody can resume any more. Never throws.
     *
     * @param now The current time in epoch milliseconds.
     */
    async tick(now = Date.now()): Promise<void> {
        if (this.ticking) return
        this.ticking = true
        try {
            const due = new Set<string>()
            for (const [id, stream] of this.streams) {
                stream.tick(now)
                const expiry = stream.expiry(now)
                if (expiry) this.finish(stream, expiry)
                if (stream.closedAt !== undefined && now - stream.closedAt >= this.policy.resumeGraceMs) {
                    this.streams.delete(id)
                } else if (
                    !stream.isClosed &&
                    now - (this.validatedAt.get(stream.identity.nodeId) ?? 0) >= this.policy.revalidateMs
                ) {
                    due.add(stream.identity.nodeId)
                }
            }
            await Promise.all([...due].map((nodeId) => this.revalidate(nodeId)))
            this.forgetIdleState()
        } finally {
            this.ticking = false
        }
    }

    private forgetIdleState(): void {
        const accounts = new Set([...this.streams.values()].map((stream) => stream.identity.userId))
        for (const userId of this.accountBudgets.keys()) if (!accounts.has(userId)) this.accountBudgets.delete(userId)
        const nodes = new Set([...this.streams.values()].map((stream) => stream.identity.nodeId))
        for (const nodeId of this.validatedAt.keys()) if (!nodes.has(nodeId)) this.validatedAt.delete(nodeId)
    }
}
