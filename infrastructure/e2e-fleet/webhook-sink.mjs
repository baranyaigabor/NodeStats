import { appendFileSync, mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { PORTS, statePath } from './config.mjs'

const MAX_BODY_BYTES = 64 * 1024
const REDACTED_HEADERS = ['authorization', 'cookie', 'x-api-key']

/** File that receives one JSON line for every request the sink answers. */
export const WEBHOOK_LOG = statePath('webhook', 'requests.jsonl')

function redact(headers) {
    return Object.fromEntries(
        Object.entries(headers).map(([name, value]) => [name, REDACTED_HEADERS.includes(name) ? '[redacted]' : value]),
    )
}

/**
 * Starts a local receiver for webhook and ntfy notifications. Every request is answered with 200 and recorded.
 *
 * @returns {import('node:http').Server} The listening server.
 */
export function startWebhookSink() {
    mkdirSync(dirname(WEBHOOK_LOG), { recursive: true })
    const server = createServer((request, response) => {
        const chunks = []
        let size = 0
        request.on('data', (chunk) => {
            size += chunk.length
            if (size <= MAX_BODY_BYTES) chunks.push(chunk)
        })
        request.on('end', () => {
            const entry = {
                at: new Date().toISOString(),
                method: request.method,
                url: request.url,
                headers: redact(request.headers),
                body: Buffer.concat(chunks).toString('utf8'),
            }
            appendFileSync(WEBHOOK_LOG, JSON.stringify(entry) + '\n')
            response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
        })
    })
    server.listen(PORTS.webhook, '127.0.0.1')
    return server
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) startWebhookSink()
