/**
 * Tolerant readers of the network sections an agent reports: `listeners`, `meshVpn` and `authEvents`. They reuse
 * the entry schemas of the shared contract, but they read every list entry on its own and keep a vocabulary
 * they do not know as text, so a newer agent never blanks a panel and a malformed entry is counted, not hidden.
 * @module
 */
import { z } from 'zod'
import {
    authNamedCountSchema,
    authSessionSchema,
    listenerSchema,
    meshInterfaceSchema,
    NETWORK_SECTION_LIMITS,
    SectionStatusSchema,
    type SectionStatus,
} from '@fullstack-starter/shared'
import { parseSectionPayload } from '@/lib/monitor/sections/section-payload'
import type { NodeSection } from '@/lib/monitor/sections/section-model'
import { lenient, parseEntries } from '../insights/tolerant'

const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const timestamp = z.iso.datetime({ offset: true })
const token = z.string().max(64)

/** A listener entry as the shared contract defines it. */
export type ListenerEntry = z.infer<typeof listenerSchema>

const ListenersWireSchema = z.object({
    availability: lenient(SectionStatusSchema),
    platform: lenient(token),
    processRates: lenient(z.enum(['available', 'unavailable'])),
    coverage: lenient(z.enum(['complete', 'partial'])),
    partialReasons: lenient(z.array(z.string().max(32)).max(16)),
    total: lenient(count),
    uninspectableProcesses: lenient(count),
    listeners: lenient(z.array(z.unknown()).max(NETWORK_SECTION_LIMITS.listeners)),
})

/** What the `listeners` section says. `availability` is `ok` only when the socket table was read. */
export interface ListenersReading {
    readonly availability: SectionStatus
    readonly platform?: string
    readonly processRates?: 'available' | 'unavailable'
    readonly partial: boolean
    readonly partialReasons: readonly string[]
    /** Listeners the agent found. It can exceed the list. */
    readonly total?: number
    /** Processes the agent could not inspect, so their sockets are not in the list. Older agents do not tell. */
    readonly uninspectable?: number
    readonly listeners: readonly ListenerEntry[]
    readonly skipped: number
}

/**
 * Reads the `listeners` section.
 * @param section The section of the node, or `undefined` while it loads.
 * @returns The reading, or `undefined` when the section carries no data.
 */
export function readListeners(section: NodeSection | undefined): ListenersReading | undefined {
    const wire = parseSectionPayload(section, ListenersWireSchema)
    if (wire === undefined) return undefined
    const { entries, skipped } = parseEntries(listenerSchema, wire.listeners)
    const reasons = wire.partialReasons ?? []
    return {
        availability: wire.availability ?? (wire.listeners === undefined ? 'unknown' : 'ok'),
        platform: wire.platform,
        processRates: wire.processRates,
        partial: wire.coverage === 'partial' || reasons.length > 0,
        partialReasons: reasons,
        total: wire.total,
        uninspectable: wire.uninspectableProcesses,
        listeners: entries,
        skipped,
    }
}

const PeerWireSchema = z.object({
    peerId: z.string().max(64),
    name: lenient(token),
    interface: lenient(token),
    online: lenient(z.boolean()),
    path: lenient(z.string().max(16)),
    relay: lenient(token),
    pathSince: lenient(timestamp),
    handshake: lenient(z.string().max(16)),
    lastHandshakeAt: lenient(timestamp),
    rttMs: lenient(z.number().finite().min(0)),
    rttAt: lenient(timestamp),
})

const AdapterWireSchema = z.object({
    kind: token,
    status: lenient(SectionStatusSchema),
    collectedAt: lenient(timestamp),
    backendState: lenient(z.string().max(32)),
    interfaces: lenient(z.array(meshInterfaceSchema).max(NETWORK_SECTION_LIMITS.meshInterfaces)),
    total: lenient(count),
    peers: lenient(z.array(z.unknown()).max(NETWORK_SECTION_LIMITS.meshPeers)),
})

const MeshWireSchema = z.object({
    adapters: lenient(z.array(z.unknown()).max(NETWORK_SECTION_LIMITS.meshAdapters)),
})

/** One mesh peer. Path and handshake keep the agent vocabulary as text. */
export type MeshPeerReading = z.infer<typeof PeerWireSchema>

/** One VPN adapter with its peers. */
export interface MeshAdapterReading {
    readonly kind: string
    readonly status: SectionStatus
    readonly collectedAt?: string
    readonly backendState?: string
    readonly interfaces: readonly { name: string; peerCount?: number }[]
    readonly total?: number
    readonly peers: readonly MeshPeerReading[]
    readonly skippedPeers: number
}

/** What the `meshVpn` section says. */
export interface MeshVpnReading {
    readonly adapters: readonly MeshAdapterReading[]
    readonly skippedAdapters: number
}

function adapterReading(wire: z.infer<typeof AdapterWireSchema>): MeshAdapterReading {
    const { entries, skipped } = parseEntries(PeerWireSchema, wire.peers)
    return {
        kind: wire.kind,
        status: wire.status ?? 'ok',
        collectedAt: wire.collectedAt,
        backendState: wire.backendState,
        interfaces: wire.interfaces ?? [],
        total: wire.total,
        peers: entries,
        skippedPeers: skipped,
    }
}

/**
 * Reads the `meshVpn` section.
 * @param section The section of the node, or `undefined` while it loads.
 * @returns The reading, or `undefined` when the section carries no data.
 */
export function readMeshVpn(section: NodeSection | undefined): MeshVpnReading | undefined {
    const wire = parseSectionPayload(section, MeshWireSchema)
    if (wire === undefined) return undefined
    const { entries, skipped } = parseEntries(AdapterWireSchema, wire.adapters)
    return { adapters: entries.map(adapterReading), skippedAdapters: skipped }
}

const AuthBucketWireSchema = z.object({
    kind: z.string().max(32),
    service: lenient(z.string().max(32)),
    bucketStart: timestamp,
    count,
    users: lenient(z.array(authNamedCountSchema).max(NETWORK_SECTION_LIMITS.authNames)),
    addresses: lenient(z.array(authNamedCountSchema).max(NETWORK_SECTION_LIMITS.authNames)),
})

const AuthSessionsWireSchema = z.object({
    status: lenient(SectionStatusSchema),
    source: lenient(z.string().max(32)),
    total: lenient(count),
    items: lenient(z.array(z.unknown()).max(NETWORK_SECTION_LIMITS.authSessions)),
})

const AuthEventsWireSchema = z.object({
    coverage: lenient(z.string().max(32)),
    eventsStatus: lenient(SectionStatusSchema),
    eventsReason: lenient(z.string().max(32)),
    sourceStatus: lenient(z.record(z.string().max(32), SectionStatusSchema.optional().catch(undefined))),
    lastOkAt: lenient(timestamp),
    bucketSeconds: lenient(z.number().int().min(1)),
    windowSeconds: lenient(z.number().int().min(1)),
    includeSources: lenient(z.boolean()),
    events: lenient(z.array(z.unknown()).max(NETWORK_SECTION_LIMITS.authBuckets)),
    eventsDropped: lenient(count),
    sessions: lenient(AuthSessionsWireSchema),
})

/** One aggregated counter of the agent. Kind and service keep the agent vocabulary as text. */
export type AuthBucketReading = z.infer<typeof AuthBucketWireSchema>

/** One login session of the host. */
export type AuthSessionReading = z.infer<typeof authSessionSchema>

/** Sessions of the host as the agent lists them, bounded. */
export interface AuthSessionsReading {
    readonly status: SectionStatus
    readonly source?: string
    readonly total?: number
    readonly items: readonly AuthSessionReading[]
    readonly skipped: number
}

/** What the `authEvents` section says. */
export interface AuthEventsReading {
    /** Where the events come from, for example `journal`, `authlog`, `eventlog` or `unifiedlog`. Another source keeps its own name. */
    readonly coverage?: string
    readonly eventsStatus: SectionStatus
    /** Why the status is not what a healthy source reports, for example `stateNotWritable`. */
    readonly eventsReason?: string
    readonly sourceStatus: Readonly<Record<string, SectionStatus>>
    readonly lastOkAt?: string
    readonly bucketSeconds?: number
    readonly windowSeconds?: number
    /** Whether the host shares user names and addresses. They are shown only when it does. */
    readonly includeSources: boolean
    readonly events: readonly AuthBucketReading[]
    readonly eventsDropped?: number
    readonly sessions?: AuthSessionsReading
    readonly skippedEvents: number
}

function sessionsReading(wire: z.infer<typeof AuthSessionsWireSchema> | undefined): AuthSessionsReading | undefined {
    if (wire === undefined) return undefined
    const { entries, skipped } = parseEntries(authSessionSchema, wire.items)
    return { status: wire.status ?? 'ok', source: wire.source, total: wire.total, items: entries, skipped }
}

function definedStatuses(
    record: Readonly<Record<string, SectionStatus | undefined>> | undefined,
): Record<string, SectionStatus> {
    return Object.fromEntries(
        Object.entries(record ?? {}).flatMap(([name, status]) => (status === undefined ? [] : [[name, status]])),
    )
}

/**
 * Reads the `authEvents` section.
 * @param section The section of the node, or `undefined` while it loads.
 * @returns The reading, or `undefined` when the section carries no data.
 */
export function readAuthEvents(section: NodeSection | undefined): AuthEventsReading | undefined {
    const wire = parseSectionPayload(section, AuthEventsWireSchema)
    if (wire === undefined) return undefined
    const { entries, skipped } = parseEntries(AuthBucketWireSchema, wire.events)
    return {
        coverage: wire.coverage,
        eventsStatus: wire.eventsStatus ?? 'ok',
        eventsReason: wire.eventsReason,
        sourceStatus: definedStatuses(wire.sourceStatus),
        lastOkAt: wire.lastOkAt,
        bucketSeconds: wire.bucketSeconds,
        windowSeconds: wire.windowSeconds,
        includeSources: wire.includeSources === true,
        events: entries,
        eventsDropped: wire.eventsDropped,
        sessions: sessionsReading(wire.sessions),
        skippedEvents: skipped,
    }
}
