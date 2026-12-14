import type { SummaryFeedSelection } from '@fullstack-starter/shared'
import { parseRetryAfterMs } from '@/lib/api/errors'
import { apiStreamFetch } from '@/lib/api/fetch'
import { apiUrl } from '@/lib/api/url'
import { SummaryFeedUnavailableError, type FeedBody } from './summary-feed-client'

const NOT_A_STREAM_STATUS = 501

/**
 * Builds the function that opens the summary feed with the session of this window.
 *
 * @param selection Metric groups and workloads to ask for.
 * @returns A function that opens one stream and rejects with {@link SummaryFeedUnavailableError} on a refusal.
 */
export function createSummaryFeedTransport(
    selection: SummaryFeedSelection,
): (signal: AbortSignal) => Promise<FeedBody> {
    const query = new URLSearchParams({ metrics: selection.metrics.join(','), workloads: String(selection.workloads) })
    return async (signal) => {
        const response = await apiStreamFetch(apiUrl('/monitor/summary-feed?' + query), {
            cache: 'no-store',
            headers: { Accept: 'text/event-stream' },
            signal,
        })
        if (!response.ok)
            throw new SummaryFeedUnavailableError(
                'The live feed is unavailable.',
                response.status,
                parseRetryAfterMs(response.headers.get('retry-after')),
            )
        if (!response.body || !response.headers.get('content-type')?.startsWith('text/event-stream'))
            throw new SummaryFeedUnavailableError(
                'The live feed did not answer with an event stream.',
                NOT_A_STREAM_STATUS,
            )
        return response.body
    }
}
