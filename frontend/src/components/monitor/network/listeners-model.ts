/**
 * View model of the listening ports: classification of the bind address, grouping by owning process,
 * filtering and sorting. Everything here is pure, so the table only draws what these functions compute.
 * @module
 */
import { compareText, directionSign, type TableSort } from '../insights/sorting'
import type { ListenerEntry, ListenersReading } from './network-sections'

/** How far a listener is reachable, judged from its bind address alone. It is a hint, not a firewall verdict. */
export type Exposure = 'all-interfaces' | 'loopback' | 'interface'

/** How an exposure is worded and weighted. The label always says it, the tone only supports it. */
export interface ExposureView {
    readonly label: string
    readonly tone: 'ok' | 'warn' | 'muted'
    readonly detail: string
}

/** Wording of every exposure. */
export const EXPOSURE_VIEWS: Readonly<Record<Exposure, ExposureView>> = {
    'all-interfaces': {
        label: 'All interfaces',
        tone: 'warn',
        detail: 'Bound to a wildcard address, so it accepts connections on every network interface of the host.',
    },
    loopback: {
        label: 'Loopback only',
        tone: 'ok',
        detail: 'Bound to the loopback address, so only processes on this host can connect.',
    },
    interface: {
        label: 'One interface',
        tone: 'muted',
        detail: 'Bound to the address of a single network interface.',
    },
}

/** One process that owns a socket. The start identity keeps a reused PID apart from the earlier process. */
export interface OwnerView {
    readonly key: string
    readonly pid?: number
    readonly started?: string
    readonly name?: string
}

/** One listening socket, ready to draw. IPv4 and IPv6 are always separate rows. */
export interface ListenerRow {
    readonly key: string
    readonly protocol: 'tcp' | 'udp'
    readonly family: 'ipv4' | 'ipv6'
    readonly address: string
    readonly port: number
    readonly exposure: Exposure
    readonly owners: readonly OwnerView[]
    readonly ownersTruncated: boolean
}

/** The rows of one process, or of the sockets whose owner is not visible. */
export interface ProcessGroup {
    readonly key: string
    readonly label: string
    readonly owner?: OwnerView
    /** The owner is not visible, so the sockets are shown as such and not attributed to a guess. */
    readonly unknownOwner: boolean
    readonly rows: readonly ListenerRow[]
}

/** Columns the table sorts by. */
export const LISTENER_SORT_KEYS = ['port', 'protocol', 'address', 'owner', 'exposure'] as const

/** One sortable column. */
export type ListenerSortKey = (typeof LISTENER_SORT_KEYS)[number]

/** Current sort of the table. */
export type ListenerSort = TableSort<ListenerSortKey>

/** Protocol choices of the filter. */
export const PROTOCOL_FILTERS = ['all', 'tcp', 'udp'] as const

/** IP family choices of the filter. */
export const FAMILY_FILTERS = ['all', 'ipv4', 'ipv6'] as const

/** What the viewer filters by. */
export interface ListenerFilter {
    readonly query: string
    readonly protocol: (typeof PROTOCOL_FILTERS)[number]
    readonly family: (typeof FAMILY_FILTERS)[number]
    readonly wildcardOnly: boolean
}

/** Counters of a set of rows. */
export interface ListenerSummary {
    readonly total: number
    readonly tcp: number
    readonly udp: number
    readonly ipv4: number
    readonly ipv6: number
    readonly allInterfaces: number
    readonly unknownOwner: number
}

/** The filter that shows everything. */
export const NO_LISTENER_FILTER: ListenerFilter = { query: '', protocol: 'all', family: 'all', wildcardOnly: false }

/** The sort that follows the order the agent reports. */
export const DEFAULT_LISTENER_SORT: ListenerSort = { key: 'port', direction: 'asc' }

/** Key of the group of sockets whose owner is not visible. */
export const UNKNOWN_OWNER_KEY = 'unknown-owner'

/** Label of the group of sockets whose owner is not visible. */
export const UNKNOWN_OWNER_LABEL = 'Unknown owner'

const UNOWNED_SORT_LAST = '\uffff'
const WILDCARD_ADDRESSES: ReadonlySet<string> = new Set(['0.0.0.0', '::', '[::]', '*', '0:0:0:0:0:0:0:0'])
const IPV4_LOOPBACK = /^127(?:\.\d{1,3}){3}$/
const IPV4_MAPPED_PREFIX = '::ffff:'
const LOOPBACK_V6: ReadonlySet<string> = new Set(['::1', '[::1]', '0:0:0:0:0:0:0:1'])
const SORT_RANK: Record<Exposure, number> = { 'all-interfaces': 0, interface: 1, loopback: 2 }

function stripMappedPrefix(address: string): string {
    const lower = address.toLowerCase()
    return lower.startsWith(IPV4_MAPPED_PREFIX) ? lower.slice(IPV4_MAPPED_PREFIX.length) : lower
}

/**
 * Judges how widely a bind address is reachable. A wildcard bind accepts connections on every interface, a
 * loopback bind only from the machine itself, and any other address on one interface.
 * @param address The literal bind address.
 * @param wildcard Flag the agent set for `0.0.0.0` and `::`.
 */
export function classifyExposure(address: string, wildcard: boolean | undefined): Exposure {
    const plain = stripMappedPrefix(address)
    if (wildcard === true || WILDCARD_ADDRESSES.has(plain)) return 'all-interfaces'
    if (IPV4_LOOPBACK.test(plain) || LOOPBACK_V6.has(plain)) return 'loopback'
    return 'interface'
}

/**
 * Identity of an owning process. PID and start identity together, so a PID that the system reused never joins
 * the group of the earlier process.
 * @param owner Owner as the agent reports it.
 */
export function ownerKey(owner: { pid?: number; started?: string; name?: string }): string {
    if (owner.pid === undefined) return `name:${owner.name ?? ''}`
    return `pid:${owner.pid}:${owner.started ?? 'unknown'}`
}

function ownerView(owner: NonNullable<ListenerEntry['owners']>[number]): OwnerView {
    return { key: ownerKey(owner), pid: owner.pid, started: owner.started, name: owner.name }
}

/**
 * Turns the listeners of a report into rows.
 * @param entries Listeners of the report.
 */
export function toListenerRows(entries: readonly ListenerEntry[]): ListenerRow[] {
    return entries.map((entry) => ({
        key: `${entry.protocol}/${entry.family}/${entry.address}/${entry.port}`,
        protocol: entry.protocol,
        family: entry.family,
        address: entry.address,
        port: entry.port,
        exposure: classifyExposure(entry.address, entry.wildcard),
        owners: (entry.owners ?? []).map(ownerView),
        ownersTruncated: entry.ownersTruncated === true,
    }))
}

/**
 * Display name of an owner.
 * @param owner The owner.
 */
export function ownerLabel(owner: OwnerView): string {
    const name = owner.name ?? 'unnamed process'
    return owner.pid === undefined ? name : `${name} (${owner.pid})`
}

function rowOwnerText(row: ListenerRow): string {
    return row.owners.length === 0 ? UNOWNED_SORT_LAST : row.owners.map(ownerLabel).join(', ')
}

function compareBy(key: ListenerSortKey, left: ListenerRow, right: ListenerRow): number {
    switch (key) {
        case 'port':
            return left.port - right.port
        case 'protocol':
            return compareText(left.protocol, right.protocol)
        case 'address':
            return compareText(left.address, right.address)
        case 'owner':
            return compareText(rowOwnerText(left), rowOwnerText(right))
        case 'exposure':
            return SORT_RANK[left.exposure] - SORT_RANK[right.exposure]
        default: {
            const unreachable: never = key
            return unreachable
        }
    }
}

function compareRows(left: ListenerRow, right: ListenerRow): number {
    return (
        left.port - right.port ||
        compareText(left.protocol, right.protocol) ||
        compareText(left.family, right.family) ||
        compareText(left.address, right.address)
    )
}

/**
 * Sorts rows by one column. Equal values keep a fixed order by port, protocol, family and address, so the table
 * never reshuffles between two reads.
 * @param rows Rows to sort.
 * @param sort Column and direction.
 */
export function sortListeners(rows: readonly ListenerRow[], sort: ListenerSort): ListenerRow[] {
    const sign = directionSign(sort.direction)
    return [...rows].sort((left, right) => sign * compareBy(sort.key, left, right) || compareRows(left, right))
}

function matchesQuery(row: ListenerRow, query: string): boolean {
    const needle = query.trim().toLowerCase()
    if (needle === '') return true
    return needle
        .split(/\s+/)
        .every(
            (term) =>
                String(row.port).startsWith(term) ||
                row.address.toLowerCase().includes(term) ||
                row.protocol.startsWith(term) ||
                row.owners.some(
                    (owner) => owner.name?.toLowerCase().includes(term) === true || String(owner.pid) === term,
                ),
        )
}

/**
 * Keeps the rows that match every active filter.
 * @param rows Rows to filter.
 * @param filter What the viewer asked for.
 */
export function filterListeners(rows: readonly ListenerRow[], filter: ListenerFilter): ListenerRow[] {
    return rows.filter(
        (row) =>
            (filter.protocol === 'all' || row.protocol === filter.protocol) &&
            (filter.family === 'all' || row.family === filter.family) &&
            (!filter.wildcardOnly || row.exposure === 'all-interfaces') &&
            matchesQuery(row, filter.query),
    )
}

/**
 * Groups rows by owning process. A socket shared by several processes appears in the group of each one, and a
 * socket without a visible owner goes to the group of unknown owners at the end.
 * @param rows Rows to group, already filtered and sorted.
 */
export function groupByProcess(rows: readonly ListenerRow[]): ProcessGroup[] {
    const groups = new Map<string, { owner?: OwnerView; rows: ListenerRow[] }>()
    const add = (key: string, owner: OwnerView | undefined, row: ListenerRow) => {
        const group = groups.get(key) ?? { owner, rows: [] }
        group.rows.push(row)
        groups.set(key, group)
    }
    for (const row of rows) {
        if (row.owners.length === 0) add(UNKNOWN_OWNER_KEY, undefined, row)
        for (const owner of row.owners) add(owner.key, owner, row)
    }
    return [...groups]
        .map(([key, { owner, rows: members }]) => ({
            key,
            label: owner ? ownerLabel(owner) : UNKNOWN_OWNER_LABEL,
            owner,
            unknownOwner: owner === undefined,
            rows: members,
        }))
        .sort(
            (left, right) =>
                Number(left.unknownOwner) - Number(right.unknownOwner) || compareText(left.label, right.label),
        )
}

/**
 * Counts a set of rows.
 * @param rows Rows to count.
 */
export function summarizeListeners(rows: readonly ListenerRow[]): ListenerSummary {
    const countOf = (predicate: (row: ListenerRow) => boolean) => rows.filter(predicate).length
    return {
        total: rows.length,
        tcp: countOf((row) => row.protocol === 'tcp'),
        udp: countOf((row) => row.protocol === 'udp'),
        ipv4: countOf((row) => row.family === 'ipv4'),
        ipv6: countOf((row) => row.family === 'ipv6'),
        allInterfaces: countOf((row) => row.exposure === 'all-interfaces'),
        unknownOwner: countOf((row) => row.owners.length === 0),
    }
}

const PERMISSION_TEXT =
    'The sockets of processes the agent cannot inspect, such as processes of another user or of root, are left out of the list. They are not listed without an owner. Run the agent with more privileges to see them.'

/** Sentences that explain why the list may be incomplete, one per reason the agent gave. */
const PARTIAL_REASON_TEXT: Readonly<Record<string, string>> = {
    permission: PERMISSION_TEXT,
    otherNamespace: 'Processes in another network namespace are not covered.',
    truncated: 'The size or time bound of the agent was hit, so the list is cut.',
}

function reasonText(reading: ListenersReading, reason: string): string {
    if (reason === 'permission' && reading.uninspectable !== undefined && reading.uninspectable > 0) {
        const count = reading.uninspectable
        return `${count} ${count === 1 ? 'process' : 'processes'} could not be inspected. ${PERMISSION_TEXT}`
    }
    return PARTIAL_REASON_TEXT[reason] ?? `The agent marked the list as partial (${reason}).`
}

/**
 * Explains the coverage of a report.
 * @param reading The `listeners` reading.
 * @returns One sentence per reason. A partial report without a known reason still gets one sentence.
 */
export function describeCoverage(reading: ListenersReading): string[] {
    if (!reading.partial) return []
    const known = reading.partialReasons.map((reason) => reasonText(reading, reason))
    return known.length > 0 ? known : ['The agent marked the list as partial.']
}

/**
 * Number of listeners the agent found beyond the list it sent.
 * @param reading The `listeners` reading.
 */
export function unlistedCount(reading: ListenersReading): number {
    return Math.max(0, (reading.total ?? reading.listeners.length) - reading.listeners.length)
}
