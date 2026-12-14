/**
 * HTTP transport of the log stream: the event stream of the browser endpoint and the request that ends a stream.
 * It uses the shared fetch helpers, so the session cookie of the web app and the bearer token of the native apps
 * work as they do for every other call.
 * @module
 */
import { parseRetryAfterMs } from '@/lib/api/errors'
import { apiFetch, apiStreamFetch } from '@/lib/api/fetch'
import { apiUrl } from '@/lib/api/url'
import { LOG_REFUSAL_MAX_CHARS } from './log-limits'
import { LogStreamRefusal, type LogStreamTransport, type StreamQuery, type StreamRequest } from './log-stream-types'

const HTTP_UNAUTHORIZED = 401
const HTTP_NOT_ACCEPTABLE = 406

function pathOf(nodeId: string): string {
    return `/monitor/nodes/${encodeURIComponent(nodeId)}/logs`
}

function queryString(query: StreamQuery): string {
    const params = new URLSearchParams()
    for (const [name, value] of Object.entries(query)) {
        if (value !== undefined) params.set(name, String(value))
    }
    return params.toString()
}

async function readRefusal(response: Response): Promise<LogStreamRefusal> {
    const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'))
    if (response.status === HTTP_UNAUTHORIZED) {
        return new LogStreamRefusal('Please sign in again.', response.status, 'UNAUTHENTICATED')
    }
    let body: unknown
    try {
        body = JSON.parse((await response.text()).slice(0, LOG_REFUSAL_MAX_CHARS))
    } catch {
        body = undefined
    }
    const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}
    const raw = record.message
    const message = Array.isArray(raw) ? raw.join('. ') : typeof raw === 'string' ? raw : undefined
    const code = typeof record.code === 'string' ? record.code : undefined
    return new LogStreamRefusal(message ?? 'The log stream could not be opened.', response.status, code, retryAfterMs)
}

/** The transport of the application. */
export const httpLogTransport: LogStreamTransport = {
    async open({ nodeId, query, lastEventId, signal }: StreamRequest) {
        const headers: Record<string, string> = { Accept: 'text/event-stream' }
        if (lastEventId !== undefined) headers['Last-Event-ID'] = String(lastEventId)
        const response = await apiStreamFetch(apiUrl(`${pathOf(nodeId)}/stream?${queryString(query)}`), {
            cache: 'no-store',
            headers,
            signal,
        })
        if (!response.ok) throw await readRefusal(response)
        if (!response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
            throw new LogStreamRefusal(
                'The server did not answer with an event stream.',
                HTTP_NOT_ACCEPTABLE,
                'NOT_A_STREAM',
            )
        }
        return response.body
    },
    async cancel(nodeId, streamId) {
        try {
            await apiFetch(apiUrl(`${pathOf(nodeId)}/streams/${encodeURIComponent(streamId)}`), {
                method: 'DELETE',
                cache: 'no-store',
                keepalive: true,
            })
        } catch {
            return
        }
    },
}
