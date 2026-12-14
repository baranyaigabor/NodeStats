import type { IncomingMessage } from 'node:http'
import { request } from 'node:https'
import {
    ChannelDeliveryError,
    MAX_PROVIDER_RESPONSE_BYTES,
    type PublicPost,
    type PublicPostRequest,
    type PublicPostResponse,
} from './contract.js'
import { assertPublicHttpsUrl, guardedLookup } from './target-guard.js'

function failure(): ChannelDeliveryError {
    return new ChannelDeliveryError('Notification target is unreachable.', true)
}

function collect(response: IncomingMessage): Promise<string> {
    return new Promise((resolve) => {
        const chunks: Buffer[] = []
        let size = 0
        const finish = () => resolve(Buffer.concat(chunks).toString('utf8'))
        response.on('data', (chunk: Buffer) => {
            size += chunk.length
            if (size > MAX_PROVIDER_RESPONSE_BYTES) {
                response.destroy()
                return finish()
            }
            chunks.push(chunk)
        })
        response.on('end', finish)
        response.on('error', finish)
        response.on('close', finish)
    })
}

/**
 * Sends one POST to a user supplied HTTPS target. Every connection resolves the host through the guarded lookup,
 * redirects are never followed, the response is capped and the whole exchange is bound by the timeout.
 * @param input Target URL, headers, body and timeout.
 */
export const postPublicHttps: PublicPost = async (input: PublicPostRequest): Promise<PublicPostResponse> => {
    const url = assertPublicHttpsUrl(input.url)
    return new Promise<PublicPostResponse>((resolve, reject) => {
        const outgoing = request(
            {
                method: 'POST',
                protocol: url.protocol,
                hostname: url.hostname.replace(/^\[|\]$/g, ''),
                port: url.port || undefined,
                path: url.pathname + url.search,
                headers: { ...input.headers, 'Content-Length': Buffer.byteLength(input.body) },
                lookup: guardedLookup,
                agent: false,
                timeout: input.timeoutMs,
            },
            (response) => {
                void collect(response).then((body) => resolve({ status: response.statusCode ?? 0, body }))
            },
        )
        outgoing.on('timeout', () => outgoing.destroy(failure()))
        outgoing.on('error', () => reject(failure()))
        outgoing.end(input.body)
    })
}
