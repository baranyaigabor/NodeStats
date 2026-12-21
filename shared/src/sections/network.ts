import { z } from 'zod'
import { SECTION_META_SHAPE, SectionStatusSchema } from '../monitor-sections.js'

const timestamp = z.iso.datetime({ offset: true })
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)

/** Hard bounds the agent applies to the lists of the network sections. A consumer may reject a list beyond them. */
export const NETWORK_SECTION_LIMITS = {
    listeners: 512,
    listenerOwners: 8,
    meshPeers: 128,
    meshAdapters: 8,
    meshInterfaces: 64,
    authBuckets: 512,
    authNames: 8,
    authSessions: 64,
    uptimeChecks: 32,
    disks: 64,
    containerEngines: 8,
    uncollected: 64,
} as const

/** The state of one data source inside a section. A real zero is a number and never one of these. */
const statusSchema = SectionStatusSchema

/** Metadata the agent registry writes into every section. */
const sectionMetadata = SECTION_META_SHAPE

const shortText = z.string().max(64)
const longText = z.string().max(160)

/** Why an opt-in section that was reported before is no longer reported: the policy withdrew its grant. */
export const SECTION_REVOKED_REASONS = ['policy'] as const

/**
 * What the agent sends once, with the section status `denied`, when an opt-in capability that was
 * granted is switched off (`listeners`, `meshVpn`, `authEvents`). It carries no data, only the reason, so a
 * consumer stops showing the last value as current. An agent that never reported the section sends nothing.
 */
export const revokedSectionSchema = z.object({
    ...sectionMetadata,
    reason: z.enum(SECTION_REVOKED_REASONS),
})
export type RevokedSection = z.infer<typeof revokedSectionSchema>

/** The reasons a `listeners` report may be incomplete. A missing listener is never a closed one. */
export const LISTENER_PARTIAL_REASONS = ['permission', 'otherNamespace', 'truncated'] as const

export const listenerOwnerSchema = z.object({
    pid: z.number().int().min(0).max(2147483647).optional(),
    started: z
        .string()
        .regex(/^\d{1,24}$/)
        .optional(),
    name: shortText.optional(),
})
export const listenerSchema = z.object({
    protocol: z.enum(['tcp', 'udp']),
    family: z.enum(['ipv4', 'ipv6']),
    address: z.string().max(64),
    port: z.number().int().min(0).max(65535),
    wildcard: z.boolean().optional(),
    owners: z.array(listenerOwnerSchema).max(NETWORK_SECTION_LIMITS.listenerOwners).optional(),
    ownersTruncated: z.boolean().optional(),
})
/** The `listeners` section: listening sockets and their owners, slow tier, opt-in `networkInventory`. */
export const listenersSectionSchema = z.object({
    ...sectionMetadata,
    version: z.number().int().min(1).optional(),
    platform: shortText.optional(),
    availability: statusSchema.optional(),
    processRates: z.enum(['available', 'unavailable']).optional(),
    coverage: z.enum(['complete', 'partial']).optional(),
    partialReasons: z.array(z.enum(LISTENER_PARTIAL_REASONS)).max(LISTENER_PARTIAL_REASONS.length).optional(),
    /** Processes that could not be inspected, so their sockets are missing from the list. Absent when unknown. */
    uninspectableProcesses: count.optional(),
    total: count.optional(),
    listeners: z.array(listenerSchema).max(NETWORK_SECTION_LIMITS.listeners).optional(),
})
export type Listener = z.infer<typeof listenerSchema>
export type ListenersSection = z.infer<typeof listenersSectionSchema>

export const MESH_ADAPTER_KINDS = ['wireguard', 'tailscale'] as const
export const MESH_PATH_KINDS = ['direct', 'derp', 'relay', 'unknown'] as const
export const MESH_HANDSHAKES = ['fresh', 'stale', 'never'] as const
export const MESH_BACKEND_STATES = [
    'running',
    'stopped',
    'starting',
    'needsLogin',
    'needsMachineAuth',
    'noState',
    'unknown',
] as const

export const meshPeerSchema = z.object({
    peerId: z.string().regex(/^[0-9a-f]{8,64}$/),
    name: shortText.optional(),
    interface: shortText.optional(),
    online: z.boolean().optional(),
    path: z.enum(MESH_PATH_KINDS).optional(),
    relay: shortText.optional(),
    pathSince: timestamp.optional(),
    handshake: z.enum(MESH_HANDSHAKES).optional(),
    lastHandshakeAt: timestamp.optional(),
    rttMs: z.number().finite().min(0).optional(),
    rttAt: timestamp.optional(),
})
export const meshInterfaceSchema = z.object({
    name: shortText,
    peerCount: count.optional(),
})
export const meshAdapterSchema = z.object({
    kind: z.enum(MESH_ADAPTER_KINDS),
    status: statusSchema.optional(),
    collectedAt: timestamp.optional(),
    backendState: z.enum(MESH_BACKEND_STATES).optional(),
    interfaces: z.array(meshInterfaceSchema).max(NETWORK_SECTION_LIMITS.meshInterfaces).optional(),
    total: count.optional(),
    peers: z.array(meshPeerSchema).max(NETWORK_SECTION_LIMITS.meshPeers).optional(),
})
/** The `meshVpn` section: WireGuard and Tailscale peers, medium tier, opt-in `vpnInventory`. */
export const meshVpnSectionSchema = z.object({
    ...sectionMetadata,
    version: z.number().int().min(1).optional(),
    adapters: z.array(meshAdapterSchema).max(NETWORK_SECTION_LIMITS.meshAdapters).optional(),
})
export type MeshPeer = z.infer<typeof meshPeerSchema>
export type MeshAdapter = z.infer<typeof meshAdapterSchema>
export type MeshVpnSection = z.infer<typeof meshVpnSectionSchema>

export const AUTH_EVENT_KINDS = [
    'loginSuccess',
    'loginFailure',
    'invalidUser',
    'privilegeUse',
    'logoff',
    'logCleared',
] as const
export const AUTH_EVENT_SERVICES = [
    'sshd',
    'sudo',
    'su',
    'login',
    'console',
    'rdp',
    'network',
    'system',
    'other',
] as const
export const AUTH_COVERAGES = ['journal', 'authlog', 'eventlog', 'unifiedlog', 'none'] as const
export const AUTH_SESSION_SOURCES = ['loginctl', 'utmp', 'who', 'wts'] as const
export const AUTH_EVENTS_REASONS = ['stateNotWritable'] as const

export const authNamedCountSchema = z.object({
    name: z.string().max(128),
    count: count.optional(),
})
export const authEventBucketSchema = z.object({
    kind: z.enum(AUTH_EVENT_KINDS),
    service: z.enum(AUTH_EVENT_SERVICES),
    bucketStart: timestamp,
    count,
    users: z.array(authNamedCountSchema).max(NETWORK_SECTION_LIMITS.authNames).optional(),
    addresses: z.array(authNamedCountSchema).max(NETWORK_SECTION_LIMITS.authNames).optional(),
})
export const authSessionSchema = z.object({
    id: shortText,
    type: shortText.optional(),
    class: shortText.optional(),
    remote: z.boolean().optional(),
    service: shortText.optional(),
    state: shortText.optional(),
    startedAt: timestamp.optional(),
    user: shortText.optional(),
    remoteHost: z.string().max(128).optional(),
})
export const authSessionsSchema = z.object({
    status: statusSchema.optional(),
    source: z.enum(AUTH_SESSION_SOURCES).optional(),
    total: count.optional(),
    items: z.array(authSessionSchema).max(NETWORK_SECTION_LIMITS.authSessions).optional(),
})
/** The `authEvents` section: login sessions and aggregated authentication events, Linux, Windows and macOS, opt-in `auditEvents`. */
export const authEventsSectionSchema = z.object({
    ...sectionMetadata,
    version: z.number().int().min(1).optional(),
    coverage: z.enum(AUTH_COVERAGES).optional(),
    eventsStatus: statusSchema.optional(),
    eventsReason: z.enum(AUTH_EVENTS_REASONS).optional(),
    sourceStatus: z
        .object({
            journal: statusSchema.optional(),
            authlog: statusSchema.optional(),
            eventlog: statusSchema.optional(),
            unifiedlog: statusSchema.optional(),
        })
        .optional(),
    lastOkAt: timestamp.optional(),
    bucketSeconds: z.number().int().min(1).optional(),
    windowSeconds: z.number().int().min(1).optional(),
    includeSources: z.boolean().optional(),
    events: z.array(authEventBucketSchema).max(NETWORK_SECTION_LIMITS.authBuckets).optional(),
    eventsDropped: count.optional(),
    sessions: authSessionsSchema.optional(),
})
export type AuthEventBucket = z.infer<typeof authEventBucketSchema>
export type AgentAuthEventsSection = z.infer<typeof authEventsSectionSchema>

export const AGENT_UPTIME_CHECK_KINDS = ['http', 'tcp'] as const
export const UPTIME_HEALTHS = ['up', 'down', 'unknown'] as const

export const uptimeTlsSchema = z.object({
    error: longText.optional(),
    notAfter: timestamp.optional(),
    daysRemaining: z.number().int().optional(),
})
export const uptimeCheckSchema = z.object({
    name: shortText,
    kind: z.enum(AGENT_UPTIME_CHECK_KINDS).optional(),
    target: z.string().max(2048).optional(),
    intervalSeconds: z.number().int().min(1).optional(),
    timeoutSeconds: z.number().int().min(1).optional(),
    failureThreshold: z.number().int().min(1).optional(),
    state: z.enum(UPTIME_HEALTHS).optional(),
    lastProbeOk: z.boolean().optional(),
    consecutiveFailures: count.optional(),
    checkedAt: timestamp.optional(),
    changedAt: timestamp.optional(),
    latencyMs: count.optional(),
    httpStatus: z.number().int().min(100).max(599).optional(),
    error: longText.optional(),
    tls: uptimeTlsSchema.optional(),
})
export const uptimeRejectedSchema = z.object({
    name: shortText,
    reason: longText.optional(),
})
/** The `uptimeChecks` section: the state of the admin-configured probes, medium tier, present only with checks. */
export const uptimeChecksSectionSchema = z.object({
    ...sectionMetadata,
    version: z.number().int().min(1).optional(),
    checks: z.array(uptimeCheckSchema).max(NETWORK_SECTION_LIMITS.uptimeChecks).optional(),
    rejected: z.array(uptimeRejectedSchema).max(NETWORK_SECTION_LIMITS.uptimeChecks).optional(),
})
export type AgentUptimeCheck = z.infer<typeof uptimeCheckSchema>
export type AgentUptimeChecksSection = z.infer<typeof uptimeChecksSectionSchema>

export const INVENTORY_DISK_ID_SOURCES = ['serial', 'wwn'] as const
export const INVENTORY_ENGINE_NAMES = ['docker', 'podman', 'containerd'] as const

export const inventoryDiskSchema = z.object({
    id: z
        .string()
        .regex(/^[0-9a-f]{8,64}$/)
        .optional(),
    idSource: z.enum(INVENTORY_DISK_ID_SOURCES).optional(),
    model: shortText.optional(),
    sizeBytes: count.optional(),
})
export const inventoryEngineSchema = z.object({
    name: z.enum(INVENTORY_ENGINE_NAMES),
    version: shortText.optional(),
    source: z.enum(['server', 'client']).optional(),
})
/**
 * The `inventory` section: what the machine is, slow tier, delivered at start and on change.
 * `complete: false` means some fields were not collected this time; it never means something was removed.
 */
export const inventorySectionSchema = z.object({
    ...sectionMetadata,
    inventoryVersion: z.number().int().min(1).optional(),
    complete: z.boolean().optional(),
    uncollected: z.array(shortText).max(NETWORK_SECTION_LIMITS.uncollected).optional(),
    host: z.object({ hostname: z.string().max(128).optional(), agentVersion: shortText.optional() }).optional(),
    os: z
        .object({
            name: z.string().max(128).optional(),
            version: z.string().max(128).optional(),
            kernel: z.string().max(128).optional(),
            architecture: shortText.optional(),
        })
        .optional(),
    cpu: z
        .object({
            model: z.string().max(128).optional(),
            logicalCount: z.number().int().min(1).optional(),
            physicalCount: z.number().int().min(1).optional(),
        })
        .optional(),
    memory: z.object({ totalBytes: count.optional() }).optional(),
    disks: z.array(inventoryDiskSchema).max(NETWORK_SECTION_LIMITS.disks).optional(),
    containerEngines: z.array(inventoryEngineSchema).max(NETWORK_SECTION_LIMITS.containerEngines).optional(),
})
export type InventoryDisk = z.infer<typeof inventoryDiskSchema>
export type AgentInventorySection = z.infer<typeof inventorySectionSchema>

/** The top-level sample fields the network sections add. Each one is optional, and an absent one means no change. */
export const networkSectionsSchema = z.object({
    listeners: listenersSectionSchema.optional(),
    meshVpn: meshVpnSectionSchema.optional(),
    authEvents: authEventsSectionSchema.optional(),
    uptimeChecks: uptimeChecksSectionSchema.optional(),
    inventory: inventorySectionSchema.optional(),
})
export type NetworkSections = z.infer<typeof networkSectionsSchema>
