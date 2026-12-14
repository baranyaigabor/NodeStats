import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import { ControlCloseCode, type ServerMessage } from '@fullstack-starter/shared'
import {
    INBOUND_BURST_MESSAGES,
    INBOUND_MESSAGES_PER_SECOND,
    MAX_PENDING_INBOUND_MESSAGES,
    OUTBOUND_BUFFER_LIMIT_BYTES,
} from './control.constants.js'
import { encodeServerMessage } from './control-codec.js'
import type { NodeIdentity } from './node-control-store.js'

/** Longest close reason in bytes allowed by the WebSocket protocol. */
const MAX_CLOSE_REASON_BYTES = 123

/** One authenticated agent socket with its transport side limits: inbound rate, inbound backlog, outbound buffer. */
export class AgentConnection {
    readonly id = randomUUID()
    lastActivityAt: number
    presenceStamp: Date | null = null
    ready = false
    features: ReadonlySet<string> = new Set()
    private tokens = INBOUND_BURST_MESSAGES
    private refilledAt: number
    private pending = 0
    private tail: Promise<void> = Promise.resolve()

    constructor(
        private readonly socket: WebSocket,
        readonly identity: NodeIdentity,
        private readonly clock: () => number = Date.now,
    ) {
        this.lastActivityAt = clock()
        this.refilledAt = this.lastActivityAt
    }

    get isOpen(): boolean {
        return this.socket.readyState === WebSocket.OPEN
    }

    /** Records a sign of life from the agent. */
    touch(): void {
        this.lastActivityAt = this.clock()
    }

    /** Takes one token of the inbound budget. False means the agent sends faster than allowed. */
    allowInbound(): boolean {
        const now = this.clock()
        const refill = ((now - this.refilledAt) / 1000) * INBOUND_MESSAGES_PER_SECOND
        this.tokens = Math.min(INBOUND_BURST_MESSAGES, this.tokens + refill)
        this.refilledAt = now
        if (this.tokens < 1) return false
        this.tokens -= 1
        return true
    }

    /** Runs inbound work strictly in arrival order. False means the backlog is full and the work was dropped. */
    enqueue(work: () => Promise<void>): boolean {
        if (this.pending >= MAX_PENDING_INBOUND_MESSAGES) return false
        this.pending += 1
        this.tail = this.tail.then(work).finally(() => {
            this.pending -= 1
        })
        return true
    }

    /** Sends one message. A connection whose outbound buffer is full is closed instead of growing without bound. */
    send(message: ServerMessage): boolean {
        if (!this.isOpen) return false
        if (this.socket.bufferedAmount > OUTBOUND_BUFFER_LIMIT_BYTES) {
            this.close(ControlCloseCode.backpressure, 'Outbound buffer is full')
            return false
        }
        this.socket.send(encodeServerMessage(message), () => undefined)
        return true
    }

    /** Closes the socket with an application close code. */
    close(code: number, reason: string): void {
        if (this.socket.readyState === WebSocket.CLOSING || this.socket.readyState === WebSocket.CLOSED) return
        this.socket.close(code, Buffer.from(reason).subarray(0, MAX_CLOSE_REASON_BYTES).toString())
    }
}
