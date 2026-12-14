import type {
    LogChunkMessage,
    LogDropReason,
    LogStreamEnd,
    LogStreamEvent,
    LogStreamEndReason,
    LogStreamLimits,
    LogStreamOpen,
} from '@fullstack-starter/shared'
import { EventRing } from './event-ring.js'
import { agentLimits, type LogStreamPolicy } from './log-stream-policy.js'
import { MergeWindow, type HeldRecord, type Release } from './merge-window.js'
import { TokenBucket } from './token-bucket.js'

/** Fixed size added to every line when its bytes are counted, for the source name and the framing. */
const RECORD_OVERHEAD_BYTES = 48

/** Distinct source and reason combinations a stream counts drops for before it merges the rest. */
const MAX_DROP_KEYS = 64

/** Reasons that must not deliver lines that were still waiting in the merge window. */
const DISCARDING_REASONS: ReadonlySet<LogStreamEndReason> = new Set(['permissionRevoked', 'credentialRevoked'])

/** The browser connection a stream writes to. */
export interface LogSubscriber {
    /** Takes one event. Must not throw. */
    deliver(event: LogStreamEvent): void
    /** Bytes written to the connection that the browser has not read yet. */
    backlogBytes(): number
    /** Ends the connection after the last event. */
    close(): void
}

/** The identity and the target of a stream. */
export type LogStreamIdentity = {
    id: string
    userId: string
    nodeId: string
    connectionId: string
    target: string
}

/** What a stream counted so far. */
export type LogStreamStats = {
    received: number
    delivered: number
    dropped: Partial<Record<LogDropReason, number>>
}

/** Collaborators of a stream that live outside of it. */
export type LogStreamContext = {
    policy: LogStreamPolicy
    /** Takes one line from the budget the account shares over all of its streams. */
    takeAccountLine: (now: number) => boolean
}

type DropKey = `${LogDropReason}|${string}`

/**
 * One log stream: the lines of one workload from one agent connection, merged, limited and numbered, with a
 * bounded replay buffer for browsers that reconnect. Time is always passed in, so the stream has no timers of
 * its own.
 */
export class LogStream {
    readonly startedAt: number
    readonly windowEndsAt: number
    private readonly merge: MergeWindow
    private readonly ring: EventRing
    private readonly lines: TokenBucket
    private readonly bytes: TokenBucket
    private readonly subscribers = new Set<LogSubscriber>()
    private readonly drops = new Map<DropKey, { reason: LogDropReason; source?: string; count: number }>()
    private readonly counters: LogStreamStats = { received: 0, delivered: 0, dropped: {} }
    private nextSequence = 1
    private arrivals = 0
    private endEvent?: LogStreamEvent
    private orphanedAt: number
    private lastEventAt: number
    private lastDataAt: number
    private clock: number
    closedAt?: number

    constructor(
        readonly identity: LogStreamIdentity,
        private readonly context: LogStreamContext,
        now: number,
        windowMs: number,
    ) {
        const { policy } = context
        this.startedAt = now
        this.windowEndsAt = now + windowMs
        this.merge = new MergeWindow(policy.mergeWindowMs, policy.maxMergeRecords)
        this.ring = new EventRing(policy.ringEvents, policy.ringBytes)
        this.lines = new TokenBucket(policy.linesPerSecond, policy.lineBurst, now)
        this.bytes = new TokenBucket(policy.bytesPerSecond, policy.byteBurst, now)
        this.orphanedAt = now
        this.lastEventAt = now
        this.lastDataAt = now
        this.clock = now
    }

    get isClosed(): boolean {
        return this.closedAt !== undefined
    }

    get subscriberCount(): number {
        return this.subscribers.size
    }

    /** The sequence of the last event of the stream. `0` while it has none. */
    get lastSequence(): number {
        return this.nextSequence - 1
    }

    /** What the stream counted so far. */
    stats(): LogStreamStats {
        return { ...this.counters, dropped: { ...this.counters.dropped } }
    }

    /** The limits the agent is told to stay below. */
    limits(): LogStreamLimits {
        return agentLimits(this.context.policy)
    }

    /**
     * Takes the lines of one chunk through the stream and account budgets into the merge window. A line the
     * budgets or the window refuse is counted and later reported as one marker.
     *
     * @param message The chunk of the agent.
     * @param now The current time in epoch milliseconds.
     */
    ingest(message: LogChunkMessage, now: number): void {
        if (this.isClosed) return
        this.clock = now
        this.lastDataAt = now
        if (message.dropped) this.countDrop('agent', message.dropped.count, message.dropped.source)
        for (const input of message.records) {
            this.counters.received += 1
            const text = input.text.slice(0, this.context.policy.maxLineChars)
            const cost = Buffer.byteLength(text) + input.source.length + RECORD_OVERHEAD_BYTES
            const refused = this.refusal(cost, now)
            if (refused) {
                this.countDrop(refused, 1, input.source)
                continue
            }
            const held: HeldRecord = {
                source: input.source,
                timestamp: new Date(input.timestamp).toISOString(),
                timestampMs: Date.parse(input.timestamp),
                text,
                truncated: text.length < input.text.length,
                arrivedAt: now,
                order: this.arrivals++,
                ...(input.seq === undefined ? {} : { seq: input.seq }),
                ...(input.stream ? { stream: input.stream } : {}),
            }
            if (!this.merge.push(held)) this.countDrop('overflow', 1, input.source)
        }
    }

    private refusal(cost: number, now: number): LogDropReason | undefined {
        if (!this.lines.take(1, now)) return 'rateLimit'
        if (!this.bytes.take(cost, now)) return 'byteLimit'
        if (!this.context.takeAccountLine(now)) return 'accountLimit'
        return undefined
    }

    /**
     * Releases the lines that waited long enough, reports what was skipped and keeps quiet connections alive.
     *
     * @param now The current time in epoch milliseconds.
     */
    tick(now: number): void {
        if (this.isClosed) return
        this.clock = now
        this.publish(this.merge.release(now))
        if (now - this.lastEventAt >= this.context.policy.keepAliveMs) {
            this.lastEventAt = now
            this.broadcast({ type: 'keepalive', id: this.lastSequence, data: {} })
        }
    }

    /**
     * Why the stream has to close at this time, if it has to.
     *
     * @param now The current time in epoch milliseconds.
     * @returns `windowEnded` at the end of the window, `idle` without a browser or without data for too long.
     */
    expiry(now: number): Extract<LogStreamEndReason, 'windowEnded' | 'idle'> | undefined {
        if (now >= this.windowEndsAt) return 'windowEnded'
        const { resumeGraceMs, idleMs } = this.context.policy
        if (this.subscribers.size === 0 && now - this.orphanedAt >= resumeGraceMs) return 'idle'
        if (idleMs > 0 && now - this.lastDataAt >= idleMs) return 'idle'
        return undefined
    }

    /**
     * Connects a browser. A browser that resumes gets the events it missed, as far as the replay buffer still
     * has them, and one marker for the events that are gone. A new browser only sees what comes next.
     *
     * @param subscriber The connection.
     * @param lastEventId The last event the browser saw, when it reconnects.
     */
    subscribe(subscriber: LogSubscriber, lastEventId: number | undefined): void {
        const from = Math.min(lastEventId ?? this.lastSequence, this.lastSequence)
        this.safely(() =>
            subscriber.deliver({ type: 'open', id: from, data: this.openData(lastEventId !== undefined) }),
        )
        const { events, missed } = this.ring.since(from)
        const first = events[0]
        if (missed > 0 && first) {
            this.safely(() =>
                subscriber.deliver({
                    type: 'dropped',
                    id: first.id - 1,
                    data: { sequence: first.id - 1, count: missed, reason: 'resumeGap' },
                }),
            )
        }
        for (const event of events) this.safely(() => subscriber.deliver(event))
        const end = this.endEvent
        if (end && !events.some((event) => event.type === 'end')) this.safely(() => subscriber.deliver(end))
        if (this.isClosed) {
            this.safely(() => subscriber.close())
            return
        }
        this.subscribers.add(subscriber)
    }

    /**
     * Disconnects a browser. The stream stays open for `resumeGraceMs` so the browser can come back.
     *
     * @param subscriber The connection.
     * @param now The current time in epoch milliseconds.
     */
    unsubscribe(subscriber: LogSubscriber, now: number): void {
        if (!this.subscribers.delete(subscriber)) return
        if (this.subscribers.size === 0) this.orphanedAt = now
    }

    /**
     * Ends the stream. Lines that already arrived are delivered first, except when the permission was withdrawn.
     *
     * @param reason Why the stream ends.
     * @param now The current time in epoch milliseconds.
     * @param message A short explanation for the browser.
     */
    close(reason: LogStreamEndReason, now: number, message?: string): void {
        if (this.isClosed) return
        this.clock = now
        if (!DISCARDING_REASONS.has(reason)) this.publish(this.merge.flush())
        else this.drops.clear()
        this.closedAt = now
        const id = this.nextSequence++
        const data: LogStreamEnd = { sequence: id, reason, reconnect: false, ...(message ? { message } : {}) }
        const event: LogStreamEvent = { type: 'end', id, data }
        this.endEvent = event
        this.ring.push(event, Buffer.byteLength(JSON.stringify(data)))
        for (const subscriber of this.subscribers) {
            this.safely(() => subscriber.deliver(event))
            this.safely(() => subscriber.close())
        }
        this.subscribers.clear()
    }

    private openData(resumed: boolean): LogStreamOpen {
        const { identity, context } = this
        return {
            streamId: identity.id,
            nodeId: identity.nodeId,
            target: identity.target,
            startedAt: new Date(this.startedAt).toISOString(),
            windowEndsAt: new Date(this.windowEndsAt).toISOString(),
            sequence: this.lastSequence,
            resumed,
            retryMs: context.policy.retryMs,
            limits: this.limits(),
        }
    }

    private publish(release: Release): void {
        for (const [source, count] of release.late) this.countDrop('late', count, source)
        for (const record of release.records) {
            const id = this.nextSequence++
            const data = {
                sequence: id,
                source: record.source,
                timestamp: record.timestamp,
                text: record.text,
                ...(record.stream ? { stream: record.stream } : {}),
                ...(record.truncated ? { truncated: true } : {}),
            }
            this.counters.delivered += 1
            this.emit({ type: 'log', id, data }, Buffer.byteLength(record.text) + RECORD_OVERHEAD_BYTES)
        }
        for (const { reason, source, count } of this.drops.values()) {
            const id = this.nextSequence++
            this.emit(
                { type: 'dropped', id, data: { sequence: id, count, reason, ...(source ? { source } : {}) } },
                RECORD_OVERHEAD_BYTES,
            )
        }
        this.drops.clear()
    }

    private emit(event: LogStreamEvent, bytes: number): void {
        this.ring.push(event, bytes)
        this.lastEventAt = this.clock
        this.broadcast(event)
    }

    private broadcast(event: LogStreamEvent): void {
        for (const subscriber of [...this.subscribers]) {
            if (subscriber.backlogBytes() > this.context.policy.subscriberBacklogBytes) {
                this.dropSlow(subscriber, event.type === 'keepalive' ? event.id : event.id - 1)
                continue
            }
            this.safely(() => subscriber.deliver(event))
        }
    }

    private dropSlow(subscriber: LogSubscriber, lastDelivered: number): void {
        this.subscribers.delete(subscriber)
        if (this.subscribers.size === 0) this.orphanedAt = this.clock
        const data: LogStreamEnd = { sequence: lastDelivered, reason: 'slowConsumer', reconnect: true }
        this.safely(() => subscriber.deliver({ type: 'end', id: lastDelivered, data }))
        this.safely(() => subscriber.close())
    }

    private countDrop(reason: LogDropReason, count: number, source?: string): void {
        this.counters.dropped[reason] = (this.counters.dropped[reason] ?? 0) + count
        const named = source !== undefined && (this.drops.has(`${reason}|${source}`) || this.drops.size < MAX_DROP_KEYS)
        const key: DropKey = `${reason}|${named ? source : ''}`
        const entry = this.drops.get(key) ?? { reason, ...(named ? { source } : {}), count: 0 }
        entry.count += count
        this.drops.set(key, entry)
    }

    private safely(work: () => void): void {
        try {
            work()
        } catch {
            return
        }
    }
}
