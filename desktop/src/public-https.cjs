/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const { lookup } = require('node:dns')
const { request } = require('node:https')
const { BlockList, isIP } = require('node:net')

const MAX_URL_LENGTH = 2048
const HTTPS_PORT = 443
const MIN_UNPRIVILEGED_PORT = 1024
const MAX_PORT = 65_535
const MAX_RESPONSE_BYTES = 8 * 1024
const RESERVED_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain', '.home.arpa', '.lan', '.intranet']
const UNSAFE_RANGES = [
    ['0.0.0.0', 8, 'ipv4'],
    ['10.0.0.0', 8, 'ipv4'],
    ['100.64.0.0', 10, 'ipv4'],
    ['127.0.0.0', 8, 'ipv4'],
    ['169.254.0.0', 16, 'ipv4'],
    ['172.16.0.0', 12, 'ipv4'],
    ['192.0.0.0', 24, 'ipv4'],
    ['192.0.2.0', 24, 'ipv4'],
    ['192.88.99.0', 24, 'ipv4'],
    ['192.168.0.0', 16, 'ipv4'],
    ['198.18.0.0', 15, 'ipv4'],
    ['198.51.100.0', 24, 'ipv4'],
    ['203.0.113.0', 24, 'ipv4'],
    ['224.0.0.0', 4, 'ipv4'],
    ['240.0.0.0', 4, 'ipv4'],
    ['::', 128, 'ipv6'],
    ['::1', 128, 'ipv6'],
    ['64:ff9b::', 96, 'ipv6'],
    ['64:ff9b:1::', 48, 'ipv6'],
    ['100::', 64, 'ipv6'],
    ['2001::', 32, 'ipv6'],
    ['2001:db8::', 32, 'ipv6'],
    ['2002::', 16, 'ipv6'],
    ['fc00::', 7, 'ipv6'],
    ['fe80::', 10, 'ipv6'],
    ['fec0::', 10, 'ipv6'],
    ['ff00::', 8, 'ipv6'],
]

const unsafe = new BlockList()
for (const [network, prefix, family] of UNSAFE_RANGES) unsafe.addSubnet(network, prefix, family)

function bareHost(hostname) {
    return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}

function reservedName(host) {
    return host === 'localhost' || !host.includes('.') || RESERVED_SUFFIXES.some((suffix) => host.endsWith(suffix))
}

function assertPort(url) {
    if (!url.port) return
    const port = Number(url.port)
    if (port !== HTTPS_PORT && (port < MIN_UNPRIVILEGED_PORT || port > MAX_PORT))
        throw new Error('Use port 443 or a port from 1024 to 65535.')
}

/**
 * Tells whether an IP literal is a routable public address.
 * @param {string} address IPv4 or IPv6 literal.
 * @returns {boolean}
 */
function isPublicAddress(address) {
    const family = isIP(address)
    if (family === 0) return false
    return !unsafe.check(address, family === 4 ? 'ipv4' : 'ipv6')
}

/**
 * Validates a user supplied outbound target without touching the network. Only HTTPS with a public host name or IP
 * literal is accepted. Credentials, fragments and local names are refused. The DNS answer is checked again when the
 * connection is made.
 * @param {string} raw Untrusted URL.
 * @returns {URL}
 */
function assertPublicHttpsUrl(raw) {
    if (typeof raw !== 'string' || raw.length > MAX_URL_LENGTH || /[\s\\]/.test(raw))
        throw new Error('Enter a valid HTTPS URL.')
    let url
    try {
        url = new URL(raw)
    } catch {
        throw new Error('Enter a valid HTTPS URL.')
    }
    if (url.protocol !== 'https:') throw new Error('Use an HTTPS URL.')
    if (url.username || url.password)
        throw new Error('Remove credentials from the URL and use the secret or token field.')
    if (url.hash) throw new Error('Remove the fragment from the URL.')
    assertPort(url)
    const host = bareHost(url.hostname.toLowerCase())
    if (isIP(host) !== 0) {
        if (!isPublicAddress(host)) throw new Error('This address is not reachable from NodeStats.')
        return url
    }
    if (reservedName(host)) throw new Error('This host is not reachable from NodeStats.')
    return url
}

/**
 * Creates a `dns.lookup` replacement that fails when any resolved address is not public, so a name that resolves to
 * an internal address can never be connected to, including after a DNS change between validation and delivery.
 * @param {typeof lookup} resolve Resolver that answers with every address of a name.
 * @returns {(hostname: string, options: object, callback: Function) => void}
 */
function createGuardedLookup(resolve = lookup) {
    return (hostname, options, callback) => {
        resolve(hostname, { all: true, family: options.family }, (error, addresses) => {
            if (error) return callback(error, '')
            if (!addresses.length || !addresses.every(({ address }) => isPublicAddress(address)))
                return callback(Object.assign(new Error('Target address is not public.'), { code: 'EBLOCKED' }), '')
            if (options.all) return callback(null, addresses)
            return callback(null, addresses[0].address, addresses[0].family)
        })
    }
}

function collect(response) {
    return new Promise((resolve) => {
        let size = 0
        const finish = () => resolve()
        response.on('data', (chunk) => {
            size += chunk.length
            if (size > MAX_RESPONSE_BYTES) {
                response.destroy()
                finish()
            }
        })
        response.on('end', finish)
        response.on('error', finish)
        response.on('close', finish)
    })
}

/**
 * Creates the function that sends one POST to a user supplied HTTPS target. Every connection resolves the host
 * through the guarded lookup, redirects are never followed, the response is capped and the exchange is time bound.
 * @param {{ send?: typeof request, guardedLookup?: Function }} [dependencies] Replaceable transport pieces.
 * @returns {(input: { url: string, headers: Record<string, string>, body: string, timeoutMs: number }) => Promise<{ status: number }>}
 */
function createPublicPost({ send = request, guardedLookup = createGuardedLookup() } = {}) {
    return function postPublicHttps({ url: raw, headers, body, timeoutMs }) {
        const url = assertPublicHttpsUrl(raw)
        return new Promise((resolve, reject) => {
            const outgoing = send(
                {
                    method: 'POST',
                    protocol: url.protocol,
                    hostname: bareHost(url.hostname),
                    port: url.port || undefined,
                    path: url.pathname + url.search,
                    headers: { ...headers, 'Content-Length': Buffer.byteLength(body) },
                    lookup: guardedLookup,
                    agent: false,
                    timeout: timeoutMs,
                },
                (response) => {
                    void collect(response).then(() => resolve({ status: response.statusCode ?? 0 }))
                },
            )
            outgoing.on('timeout', () => outgoing.destroy(new Error('timeout')))
            outgoing.on('error', () => reject(new Error('Notification target is unreachable.')))
            outgoing.end(body)
        })
    }
}

module.exports = { assertPublicHttpsUrl, createGuardedLookup, createPublicPost, isPublicAddress }
