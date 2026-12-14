import { createServer, request } from 'node:http'
import { connect } from 'node:net'
import { pathToFileURL } from 'node:url'
import { PORTS } from './config.mjs'

const API_PREFIX = '/api'
const HOP_BY_HOP_HEADERS = ['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade']

/**
 * Chooses the upstream a request path belongs to, the way the production reverse proxy does.
 *
 * @param {string} path Request path including the query.
 * @param {{ backend: number, frontend: number }} upstreams Upstream ports.
 * @returns {number} The port to forward the request to.
 */
export function upstreamFor(path, upstreams) {
    const isApi = path === API_PREFIX || path.startsWith(`${API_PREFIX}/`) || path.startsWith(`${API_PREFIX}?`)
    return isApi ? upstreams.backend : upstreams.frontend
}

function forwardedHeaders(headers, remoteAddress) {
    return {
        ...headers,
        'x-forwarded-for': remoteAddress ?? '',
        'x-forwarded-host': headers.host ?? '',
        'x-forwarded-proto': 'http',
    }
}

function forwardRequest(upstreams, incoming, outgoing) {
    const port = upstreamFor(incoming.url ?? '/', upstreams)
    const upstream = request(
        {
            host: '127.0.0.1',
            port,
            method: incoming.method,
            path: incoming.url,
            headers: forwardedHeaders(incoming.headers, incoming.socket.remoteAddress),
        },
        (response) => {
            const headers = { ...response.headers }
            for (const name of HOP_BY_HOP_HEADERS) delete headers[name]
            outgoing.writeHead(response.statusCode ?? 502, headers)
            response.pipe(outgoing)
        },
    )
    upstream.on('error', () => {
        if (!outgoing.headersSent) outgoing.writeHead(502)
        outgoing.end()
    })
    outgoing.on('close', () => upstream.destroy())
    incoming.pipe(upstream)
}

function forwardUpgrade(upstreams, incoming, socket, head) {
    const port = upstreamFor(incoming.url ?? '/', upstreams)
    const upstream = connect(port, '127.0.0.1', () => {
        const headers = forwardedHeaders(incoming.headers, incoming.socket.remoteAddress)
        const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}`)
        upstream.write(`${incoming.method} ${incoming.url} HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\n`)
        if (head.length > 0) upstream.write(head)
        socket.pipe(upstream).pipe(socket)
    })
    const close = () => {
        socket.destroy()
        upstream.destroy()
    }
    upstream.on('error', close)
    socket.on('error', close)
}

/**
 * Starts the reverse proxy that puts the frontend and the backend behind one origin, including WebSocket upgrades.
 *
 * @param {{ listen: number, backend: number, frontend: number }} options Ports of the proxy and its upstreams.
 * @returns {import('node:http').Server} The listening server.
 */
export function startProxy({ listen, backend, frontend }) {
    const upstreams = { backend, frontend }
    const server = createServer((incoming, outgoing) => forwardRequest(upstreams, incoming, outgoing))
    server.on('upgrade', (incoming, socket, head) => forwardUpgrade(upstreams, incoming, socket, head))
    server.listen(listen, '0.0.0.0')
    return server
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    startProxy({ listen: PORTS.proxy, backend: PORTS.backend, frontend: PORTS.frontend })
}
