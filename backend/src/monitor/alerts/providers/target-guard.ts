import { lookup } from 'node:dns'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import { ChannelConfigurationError } from './contract.js'

const MAX_URL_LENGTH = 2048
const HTTPS_PORT = 443
const MIN_UNPRIVILEGED_PORT = 1024
const MAX_PORT = 65_535
const RESERVED_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain', '.home.arpa', '.lan', '.intranet']

const unsafeRanges: ReadonlyArray<readonly [string, number, 'ipv4' | 'ipv6']> = [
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
    ['::ffff:0:0', 96, 'ipv6'],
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
for (const [network, prefix, family] of unsafeRanges) unsafe.addSubnet(network, prefix, family)

function bareHost(hostname: string): string {
    return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}

/**
 * Tells whether an IP literal is a routable public address.
 * @param address IPv4 or IPv6 literal.
 */
export function isPublicAddress(address: string): boolean {
    const family = isIP(address)
    if (family === 0) return false
    return !unsafe.check(address, family === 4 ? 'ipv4' : 'ipv6')
}

function reservedName(host: string): boolean {
    return host === 'localhost' || !host.includes('.') || RESERVED_SUFFIXES.some((suffix) => host.endsWith(suffix))
}

function assertPort(url: URL): void {
    if (!url.port) return
    const port = Number(url.port)
    if (port !== HTTPS_PORT && (port < MIN_UNPRIVILEGED_PORT || port > MAX_PORT))
        throw new ChannelConfigurationError('Use port 443 or a port from 1024 to 65535.')
}

/**
 * Validates a user supplied outbound target without touching the network.
 * Only HTTPS with a public host name or IP literal is accepted. Credentials in the URL and local names are refused.
 * The DNS answer is checked again when the connection is made.
 * @param raw Untrusted URL.
 */
export function assertPublicHttpsUrl(raw: string): URL {
    if (raw.length > MAX_URL_LENGTH || /[\s\\]/.test(raw))
        throw new ChannelConfigurationError('Enter a valid HTTPS URL.')
    let url: URL
    try {
        url = new URL(raw)
    } catch {
        throw new ChannelConfigurationError('Enter a valid HTTPS URL.')
    }
    if (url.protocol !== 'https:') throw new ChannelConfigurationError('Use an HTTPS URL.')
    if (url.username || url.password)
        throw new ChannelConfigurationError('Remove credentials from the URL and use the secret or token field.')
    if (url.hash) throw new ChannelConfigurationError('Remove the fragment from the URL.')
    assertPort(url)
    const host = bareHost(url.hostname.toLowerCase())
    if (isIP(host) !== 0) {
        if (!isPublicAddress(host)) throw new ChannelConfigurationError('This address is not reachable from NodeStats.')
        return url
    }
    if (reservedName(host)) throw new ChannelConfigurationError('This host is not reachable from NodeStats.')
    return url
}

/**
 * `dns.lookup` replacement that fails when any resolved address is not public, so a name that resolves to an
 * internal address can never be connected to, including after a DNS change between validation and delivery.
 * @param hostname Name being connected to.
 * @param options Lookup options of the socket.
 * @param callback Receives the first public address or an error.
 */
export const guardedLookup: LookupFunction = (hostname, options, callback) => {
    lookup(hostname, { all: true, family: options.family }, (error, addresses) => {
        if (error) return callback(error, '')
        if (!addresses.length || !addresses.every(({ address }) => isPublicAddress(address)))
            return callback(Object.assign(new Error('Target address is not public.'), { code: 'EBLOCKED' }), '')
        if (options.all) return callback(null, addresses)
        return callback(null, addresses[0].address, addresses[0].family)
    })
}
