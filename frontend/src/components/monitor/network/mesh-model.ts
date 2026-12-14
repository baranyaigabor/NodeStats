/**
 * View model of the VPN and mesh peers: wording and weight of the path, the handshake and the backend state,
 * ordering of the peers and the counters of an adapter. The agent vocabulary is open, so a value this client does
 * not know is shown as the text the agent sent.
 * @module
 */
import { compareText } from '../insights/sorting'
import type { MeshAdapterReading, MeshPeerReading } from './network-sections'

/** How a state is worded and weighted. The label always says it, the tone only supports it. */
export interface StateView {
    readonly label: string
    readonly tone: 'ok' | 'warn' | 'muted'
    readonly detail: string
}

const SHORT_ID_LENGTH = 8
const NOT_REPORTED: StateView = { label: 'Not reported', tone: 'muted', detail: 'The source did not report this.' }

const PATH_VIEWS: Readonly<Record<string, StateView>> = {
    direct: { label: 'Direct', tone: 'ok', detail: 'Traffic goes straight between the two machines.' },
    derp: { label: 'Relayed (DERP)', tone: 'warn', detail: 'Traffic goes through a Tailscale DERP relay.' },
    relay: { label: 'Relayed', tone: 'warn', detail: 'Traffic goes through a relay.' },
    unknown: { label: 'Path unknown', tone: 'muted', detail: 'The source could not tell which path is in use.' },
}

const HANDSHAKE_VIEWS: Readonly<Record<string, StateView>> = {
    fresh: { label: 'Fresh', tone: 'ok', detail: 'The last handshake is recent.' },
    stale: { label: 'Stale', tone: 'warn', detail: 'The last handshake is older than the tunnel keeps alive.' },
    never: { label: 'Never', tone: 'warn', detail: 'This peer has never completed a handshake.' },
}

const BACKEND_VIEWS: Readonly<Record<string, StateView>> = {
    running: { label: 'Running', tone: 'ok', detail: 'The client is connected.' },
    stopped: { label: 'Stopped', tone: 'warn', detail: 'The client is installed but not running.' },
    starting: { label: 'Starting', tone: 'muted', detail: 'The client is still starting.' },
    needsLogin: { label: 'Needs login', tone: 'warn', detail: 'The client waits for the user to sign in.' },
    needsMachineAuth: {
        label: 'Needs approval',
        tone: 'warn',
        detail: 'An admin has to approve this machine in the network.',
    },
    noState: { label: 'No state', tone: 'muted', detail: 'The client has no state yet.' },
    unknown: { label: 'Unknown', tone: 'muted', detail: 'The client state could not be determined.' },
}

const ADAPTER_NAMES: Readonly<Record<string, string>> = { wireguard: 'WireGuard', tailscale: 'Tailscale' }

function viewOf(views: Readonly<Record<string, StateView>>, value: string | undefined): StateView {
    if (value === undefined) return NOT_REPORTED
    return Object.hasOwn(views, value)
        ? views[value]
        : { label: value, tone: 'muted', detail: 'A value this version does not know.' }
}

/**
 * Wording of the network path of a peer.
 * @param path Path the source reported.
 */
export function pathView(path: string | undefined): StateView {
    return viewOf(PATH_VIEWS, path)
}

/**
 * Wording of the handshake freshness of a peer.
 * @param handshake Freshness the source reported.
 */
export function handshakeView(handshake: string | undefined): StateView {
    return viewOf(HANDSHAKE_VIEWS, handshake)
}

/**
 * Wording of the state of a VPN client.
 * @param state State the client reported.
 */
export function backendStateView(state: string | undefined): StateView {
    return viewOf(BACKEND_VIEWS, state)
}

/**
 * Wording of the reachability of a peer. A peer the source says nothing about is neither online nor offline.
 * @param online What the source reported.
 */
export function onlineView(online: boolean | undefined): StateView {
    if (online === undefined)
        return { label: 'Unknown', tone: 'muted', detail: 'The source did not say whether the peer is up.' }
    return online
        ? { label: 'Online', tone: 'ok', detail: 'The peer answers.' }
        : { label: 'Offline', tone: 'muted', detail: 'The peer does not answer.' }
}

/**
 * Display name of a VPN client.
 * @param kind Kind the agent reported.
 */
export function adapterName(kind: string): string {
    return Object.hasOwn(ADAPTER_NAMES, kind) ? ADAPTER_NAMES[kind] : kind
}

/**
 * Short form of a peer identifier, enough to tell peers apart in a table.
 * @param peerId Identifier of the peer.
 */
export function shortPeerId(peerId: string): string {
    return peerId.slice(0, SHORT_ID_LENGTH)
}

/**
 * Name to show for a peer: the name the source gave, otherwise the short identifier.
 * @param peer The peer.
 */
export function peerDisplayName(peer: MeshPeerReading): string {
    return peer.name ?? shortPeerId(peer.peerId)
}

function onlineRank(online: boolean | undefined): number {
    if (online === true) return 0
    return online === false ? 2 : 1
}

/**
 * Orders peers: online first, then unknown, then offline, and by name inside each group.
 * @param peers Peers of one adapter.
 */
export function sortPeers(peers: readonly MeshPeerReading[]): MeshPeerReading[] {
    return [...peers].sort(
        (left, right) =>
            onlineRank(left.online) - onlineRank(right.online) ||
            compareText(peerDisplayName(left), peerDisplayName(right)) ||
            compareText(left.peerId, right.peerId),
    )
}

/** Counters of the peers of one adapter. */
export interface PeerSummary {
    readonly total: number
    readonly online: number
    readonly offline: number
    readonly unknown: number
    readonly direct: number
    readonly relayed: number
}

/**
 * Counts the peers of an adapter.
 * @param peers Peers of one adapter.
 */
export function summarizePeers(peers: readonly MeshPeerReading[]): PeerSummary {
    const countOf = (predicate: (peer: MeshPeerReading) => boolean) => peers.filter(predicate).length
    return {
        total: peers.length,
        online: countOf((peer) => peer.online === true),
        offline: countOf((peer) => peer.online === false),
        unknown: countOf((peer) => peer.online === undefined),
        direct: countOf((peer) => peer.path === 'direct'),
        relayed: countOf((peer) => peer.path === 'derp' || peer.path === 'relay'),
    }
}

/**
 * Number of peers the agent found beyond the list it sent.
 * @param adapter One adapter.
 */
export function unlistedPeers(adapter: MeshAdapterReading): number {
    return Math.max(0, (adapter.total ?? adapter.peers.length) - adapter.peers.length)
}
