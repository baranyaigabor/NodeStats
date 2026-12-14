import { HttpException, HttpStatus, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common'
import {
    SUMMARY_FEED_ACCOUNT_LIMIT,
    SUMMARY_FEED_FAILURE_LIMIT,
    SUMMARY_FEED_FRESH_MS,
    SUMMARY_FEED_POLL_MS,
    SUMMARY_FEED_TOTAL_LIMIT,
} from './summary-feed.constants.js'
import type { FeedListener } from './summary-feed-connection.js'
import type { FeedReading } from './summary-feed-projection.js'
import { SummaryFeedSource } from './summary-feed-source.js'

type Channel = {
    listeners: Set<FeedListener>
    timer?: NodeJS.Timeout
    latest?: FeedReading
    reading?: Promise<FeedReading>
    failures: number
}

/** A client that listens to the state of one account. */
export type FeedSubscription = { initial: FeedReading; unsubscribe(): void }

/**
 * Shares one read loop per account between all of its open streams. The loop runs only while somebody listens, so a
 * quiet account costs nothing, and the number of streams per account and per process is bounded.
 */
@Injectable()
export class SummaryFeedHub implements OnModuleDestroy {
    private readonly logger = new Logger(SummaryFeedHub.name)
    private readonly channels = new Map<string, Channel>()
    private listening = 0

    constructor(private readonly source: SummaryFeedSource) {}

    get listenerCount(): number {
        return this.listening
    }

    /**
     * Adds a listener and returns the state it starts from.
     *
     * @param accountId Account whose state is followed.
     * @param listener Receives every later reading until it unsubscribes.
     * @returns A fresh reading and the function that removes the listener.
     * @throws HttpException 429 when the account has too many streams, 503 when the process has.
     */
    async subscribe(accountId: string, listener: FeedListener): Promise<FeedSubscription> {
        const channel = this.reserve(accountId, listener)
        try {
            const initial = await this.fresh(accountId, channel)
            this.start(accountId, channel)
            return { initial, unsubscribe: () => this.release(accountId, channel, listener) }
        } catch (error) {
            this.release(accountId, channel, listener)
            throw error
        }
    }

    /**
     * Reads the account once and delivers the reading to its listeners. The loop calls it on every tick.
     *
     * @param accountId Account to refresh.
     */
    async refresh(accountId: string): Promise<void> {
        const channel = this.channels.get(accountId)
        if (!channel) return
        try {
            const reading = await this.read(accountId, channel)
            channel.failures = 0
            for (const listener of [...channel.listeners]) listener.update(reading)
        } catch (error) {
            this.handleFailure(channel, error)
        }
    }

    onModuleDestroy(): void {
        for (const [accountId, channel] of this.channels) {
            clearTimeout(channel.timer)
            for (const listener of [...channel.listeners]) listener.end('shutdown')
            this.channels.delete(accountId)
        }
    }

    private reserve(accountId: string, listener: FeedListener): Channel {
        if (this.listening >= SUMMARY_FEED_TOTAL_LIMIT)
            throw new HttpException('The live feed is busy. Try again shortly.', HttpStatus.SERVICE_UNAVAILABLE)
        const channel = this.channels.get(accountId) ?? { listeners: new Set<FeedListener>(), failures: 0 }
        if (channel.listeners.size >= SUMMARY_FEED_ACCOUNT_LIMIT)
            throw new HttpException('Too many live feeds are open for this account.', HttpStatus.TOO_MANY_REQUESTS)
        channel.listeners.add(listener)
        this.channels.set(accountId, channel)
        this.listening += 1
        return channel
    }

    private release(accountId: string, channel: Channel, listener: FeedListener): void {
        if (!channel.listeners.delete(listener)) return
        this.listening -= 1
        if (channel.listeners.size > 0) return
        clearTimeout(channel.timer)
        if (this.channels.get(accountId) === channel) this.channels.delete(accountId)
    }

    private async fresh(accountId: string, channel: Channel): Promise<FeedReading> {
        const { latest } = channel
        if (latest && Date.now() - latest.at < SUMMARY_FEED_FRESH_MS) return latest
        return this.read(accountId, channel)
    }

    private read(accountId: string, channel: Channel): Promise<FeedReading> {
        channel.reading ??= this.source.read(accountId).then(
            (reading) => {
                channel.latest = reading
                channel.reading = undefined
                return reading
            },
            (error: unknown) => {
                channel.reading = undefined
                throw error
            },
        )
        return channel.reading
    }

    private start(accountId: string, channel: Channel): void {
        if (channel.timer) return
        const tick = async () => {
            await this.refresh(accountId)
            if (this.channels.get(accountId) === channel && channel.listeners.size > 0) schedule()
        }
        const schedule = () => {
            channel.timer = setTimeout(() => void tick(), SUMMARY_FEED_POLL_MS)
            channel.timer.unref()
        }
        schedule()
    }

    private handleFailure(channel: Channel, error: unknown): void {
        channel.failures += 1
        this.logger.warn(
            `Summary feed read failed (${channel.failures}): ${error instanceof Error ? error.message : 'unknown error'}`,
        )
        if (channel.failures < SUMMARY_FEED_FAILURE_LIMIT) return
        channel.failures = 0
        for (const listener of [...channel.listeners]) listener.end('unavailable')
    }
}
