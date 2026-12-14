import {
    SUMMARY_FEED_VERSION,
    type SummaryFeedEnd,
    type SummaryFeedEvent,
    type SummaryFeedSelection,
} from '@fullstack-starter/shared'
import { SUMMARY_FEED_RETRY_MS, SUMMARY_FEED_STALL_MS } from './summary-feed.constants.js'
import { FeedProjection, type FeedReading } from './summary-feed-projection.js'

/** The output of one stream. The controller adapts the HTTP response to it, tests use a recording fake. */
export interface FeedSink {
    /** Writes a chunk. Returns `false` when the client has not read the previous data yet. */
    write(chunk: string): boolean
    end(): void
    /** Calls the listener once the client has caught up after a refused write. */
    onDrain(listener: () => void): void
}

/** A listener of the hub: one open stream of one client. */
export interface FeedListener {
    update(reading: FeedReading): void
    end(reason: SummaryFeedEnd['reason']): void
}

/**
 * Formats a frame as a Server-Sent Event. The sequence doubles as the event id.
 *
 * @param event Frame to send.
 * @returns The text of the event, ending with a blank line.
 */
export function formatFrame(event: SummaryFeedEvent): string {
    const id = event.type === 'end' ? '' : `id: ${event.seq}\n`
    return `event: ${event.type}\n${id}data: ${JSON.stringify(event)}\n\n`
}

/**
 * One open stream. It sends the snapshot, then the changes of its client, never buffers for a client that stopped
 * reading and ends with a reason the client understands.
 */
export class SummaryFeedConnection implements FeedListener {
    private readonly projection: FeedProjection
    private opened = false
    private closed = false
    private blockedSince: number | null = null

    constructor(
        private readonly sink: FeedSink,
        selection: SummaryFeedSelection,
        private readonly clock: () => number = Date.now,
        private readonly onClosed: () => void = () => undefined,
    ) {
        this.projection = new FeedProjection(selection)
        this.sink.onDrain(() => {
            this.blockedSince = null
        })
    }

    get isClosed(): boolean {
        return this.closed
    }

    /**
     * Starts the stream with a snapshot of the current state.
     *
     * @param reading Fresh state of the account.
     */
    open(reading: FeedReading): void {
        if (this.opened || this.closed) return
        this.opened = true
        this.sink.write(`retry: ${SUMMARY_FEED_RETRY_MS}\n\n`)
        this.send(this.projection.snapshot(reading))
    }

    update(reading: FeedReading): void {
        if (!this.opened || this.closed) return
        if (this.blockedSince !== null) {
            if (this.clock() - this.blockedSince >= SUMMARY_FEED_STALL_MS) this.end('overflow')
            return
        }
        const change = this.projection.change(reading)
        if (change) this.send(change)
    }

    /** Keeps an idle stream alive. A refused write is not repeated while the client is behind. */
    keepAlive(): void {
        if (!this.opened || this.closed || this.blockedSince !== null) return
        this.track(this.sink.write(': keepalive\n\n'))
    }

    end(reason: SummaryFeedEnd['reason']): void {
        if (this.closed) return
        this.sink.write(
            formatFrame({ v: SUMMARY_FEED_VERSION, type: 'end', at: new Date(this.clock()).toISOString(), reason }),
        )
        this.close()
    }

    /** Stops the stream without a closing frame, for a client that is already gone. */
    close(): void {
        if (this.closed) return
        this.closed = true
        this.sink.end()
        this.onClosed()
    }

    private send(event: SummaryFeedEvent): void {
        this.track(this.sink.write(formatFrame(event)))
    }

    private track(accepted: boolean): void {
        if (!accepted && this.blockedSince === null) this.blockedSince = this.clock()
    }
}
