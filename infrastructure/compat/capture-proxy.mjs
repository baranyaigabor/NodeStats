import { appendFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { gunzipSync } from 'node:zlib'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const SAMPLE_PATH_PATTERN = /\/api\/monitor\/samples$/
const HOP_BY_HOP_HEADERS = ['connection', 'content-length', 'host', 'keep-alive', 'transfer-encoding']
const DECODED_BODY_HEADERS = ['content-encoding']
const MAXIMUM_BODY_BYTES = 4 * 1024 * 1024

/**
 * Summarizes the body of one sample upload without keeping any credential or metric value.
 *
 * @param {Buffer} body the raw request body
 * @param {string | undefined} contentEncoding the content encoding of the request
 * @param {number} status the status the upstream server answered
 * @returns {object | null} the summary, or null when the body is not a JSON object
 */
function summarizeSample(body, contentEncoding, status) {
    try {
        const plain = contentEncoding === 'gzip' ? gunzipSync(body) : body
        const sample = JSON.parse(plain.toString('utf8'))
        const sections = Object.fromEntries(
            Object.entries(sample.sections ?? {}).map(([name, meta]) => [name, meta?.status ?? null]),
        )
        const topLevelSections = Object.keys(sample).filter(
            (key) => !['at', 'metrics', 'sections', 'tasks', 'workloadControl', 'sample', 'metalFps'].includes(key),
        )
        return {
            at: new Date().toISOString(),
            status,
            wireBytes: body.length,
            bytes: plain.length,
            metrics: Array.isArray(sample.metrics) ? sample.metrics.length : 0,
            topLevelSections,
            sectionStatuses: sections,
        }
    } catch {
        return null
    }
}

/**
 * Reads a request body up to a fixed bound.
 *
 * @param {import('node:http').IncomingMessage} request the incoming request
 * @returns {Promise<Buffer>} the body
 */
async function readBody(request) {
    const chunks = []
    let size = 0
    for await (const chunk of request) {
        size += chunk.length
        if (size > MAXIMUM_BODY_BYTES) throw new Error('The request body is too large')
        chunks.push(chunk)
    }
    return Buffer.concat(chunks)
}

/**
 * Copies the headers that may be forwarded.
 *
 * @param {import('node:http').IncomingHttpHeaders} headers the headers to copy
 * @param {string[]} [omitted] header names to leave out besides the hop by hop headers
 * @returns {Record<string, string>} the headers to forward
 */
function forwardableHeaders(headers, omitted = []) {
    return Object.fromEntries(
        Object.entries(headers)
            .filter(([name]) => !HOP_BY_HOP_HEADERS.includes(name) && !omitted.includes(name))
            .map(([name, value]) => [name, Array.isArray(value) ? value.join(', ') : String(value)]),
    )
}

/**
 * Starts a forwarding proxy that records one summary line per sample upload.
 *
 * @param {{ port: number, upstream: string, captureFile: string }} options where to listen, where to forward and where to record
 * @returns {import('node:http').Server} the listening server
 */
export function startCaptureProxy({ port, upstream, captureFile }) {
    const server = createServer(async (request, response) => {
        try {
            const body = await readBody(request)
            const hasBody = !['GET', 'HEAD'].includes(request.method)
            const answer = await fetch(upstream + request.url, {
                method: request.method,
                headers: forwardableHeaders(request.headers),
                ...(hasBody ? { body } : {}),
                redirect: 'manual',
            })
            const answerBody = Buffer.from(await answer.arrayBuffer())
            if (request.method === 'POST' && SAMPLE_PATH_PATTERN.test(request.url)) {
                const summary = summarizeSample(body, request.headers['content-encoding'], answer.status)
                if (summary) appendFileSync(captureFile, JSON.stringify(summary) + '\n')
            }
            const headers = forwardableHeaders(Object.fromEntries(answer.headers), DECODED_BODY_HEADERS)
            response.writeHead(answer.status, headers)
            response.end(answerBody)
        } catch {
            response.writeHead(502)
            response.end()
        }
    })
    server.listen(port, '127.0.0.1')
    return server
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    const { values } = parseArgs({
        options: { port: { type: 'string' }, upstream: { type: 'string' }, capture: { type: 'string' } },
    })
    startCaptureProxy({ port: Number(values.port), upstream: values.upstream, captureFile: values.capture })
}
