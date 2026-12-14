import { Injectable } from '@nestjs/common'
import type { SummaryFeedSelection } from '@fullstack-starter/shared'
import { SUMMARY_FEED_KEEPALIVE_MS, SUMMARY_FEED_MAX_LIFETIME_MS } from './summary-feed.constants.js'
import { SummaryFeedConnection, type FeedSink } from './summary-feed-connection.js'
import { SummaryFeedHub } from './summary-feed-hub.js'

/** Everything needed to open one stream. */
export type FeedAttachment = {
    accountId: string
    selection: SummaryFeedSelection
    /** Epoch milliseconds at which the session of the client ends, when it has an end. */
    sessionExpiresAt?: number
    sink: FeedSink
}

/** Opens streams: limits, the first snapshot, keepalive and the end of the session or of the stream's lifetime. */
@Injectable()
export class SummaryFeedService {
    constructor(private readonly hub: SummaryFeedHub) {}

    /**
     * Subscribes a client and sends its snapshot. The returned connection ends on its own when the session expires, the
     * maximum lifetime is reached, the client stalls or the server shuts down.
     *
     * @param attachment Account, selection, session end and output of the stream.
     * @returns The open connection. Closing it releases every resource.
     * @throws HttpException When the account or the process has too many streams. Nothing has been written then.
     */
    async attach({ accountId, selection, sessionExpiresAt, sink }: FeedAttachment): Promise<SummaryFeedConnection> {
        const timers: NodeJS.Timeout[] = []
        let release = () => undefined as void
        const connection = new SummaryFeedConnection(sink, selection, Date.now, () => {
            for (const timer of timers) clearTimeout(timer)
            release()
        })
        const subscription = await this.hub.subscribe(accountId, connection)
        release = subscription.unsubscribe
        connection.open(subscription.initial)
        const keepAlive = setInterval(() => connection.keepAlive(), SUMMARY_FEED_KEEPALIVE_MS)
        const sessionLeft = sessionExpiresAt === undefined ? Infinity : sessionExpiresAt - Date.now()
        const expires = sessionLeft < SUMMARY_FEED_MAX_LIFETIME_MS
        const end = setTimeout(
            () => connection.end(expires ? 'expired' : 'lifetime'),
            Math.max(0, Math.min(sessionLeft, SUMMARY_FEED_MAX_LIFETIME_MS)),
        )
        for (const timer of [keepAlive, end]) timer.unref()
        timers.push(keepAlive, end)
        return connection
    }
}
