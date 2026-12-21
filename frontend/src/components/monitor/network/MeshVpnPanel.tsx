'use client'

import type { SectionPanelProps } from '../sections/section-types'
import {
    InsightFacts,
    InsightNotice,
    InsightPill,
    SectionGapNotice,
    SourceStatusNotice,
} from '../insights/InsightParts'
import { formatLatency, formatSince } from '../insights/insight-format'
import { AgentSettingsLink } from '@/components/desktop/AgentSettingsLink'
import { explainMissingSection, readPolicyFlag } from '../insights/opt-in'
import { localAgentOf } from './local-agent'
import { MISSING_VALUE } from '../sections/section-status-model'
import {
    adapterName,
    backendStateView,
    handshakeView,
    onlineView,
    pathView,
    peerDisplayName,
    shortPeerId,
    sortPeers,
    summarizePeers,
    unlistedPeers,
    type StateView,
} from './mesh-model'
import { readMeshVpn, type MeshAdapterReading, type MeshPeerReading } from './network-sections'

function StatePill({ view }: { view: StateView }) {
    return (
        <InsightPill tone={view.tone} title={view.detail}>
            {view.label}
        </InsightPill>
    )
}

function PathCell({ peer, nowMs }: { peer: MeshPeerReading; nowMs: number }) {
    return (
        <>
            <StatePill view={pathView(peer.path)} />
            {peer.relay && <span className='insight-muted'> via {peer.relay}</span>}
            {peer.pathSince && <span className='insight-muted'> · changed {formatSince(peer.pathSince, nowMs)}</span>}
        </>
    )
}

function PeerRow({ peer, nowMs }: { peer: MeshPeerReading; nowMs: number }) {
    return (
        <tr>
            <td className='insight-cell-wide' title={`Peer ${peer.peerId}`}>
                {peerDisplayName(peer)}
                {peer.name && <span className='insight-muted insight-mono'> {shortPeerId(peer.peerId)}</span>}
            </td>
            <td>{peer.interface ?? MISSING_VALUE}</td>
            <td>
                <StatePill view={onlineView(peer.online)} />
            </td>
            <td>
                <PathCell peer={peer} nowMs={nowMs} />
            </td>
            <td>
                <StatePill view={handshakeView(peer.handshake)} />
                <span className='insight-muted'> {formatSince(peer.lastHandshakeAt, nowMs)}</span>
            </td>
            <td
                className='insight-num'
                title={peer.rttAt ? `Measured ${formatSince(peer.rttAt, nowMs)}` : 'Latency is not measured'}
            >
                {formatLatency(peer.rttMs)}
            </td>
        </tr>
    )
}

function PeerTable({ adapter, nowMs }: { adapter: MeshAdapterReading; nowMs: number }) {
    const peers = sortPeers(adapter.peers)
    return (
        <div className='insight-table-wrap'>
            <table className='insight-table' aria-label={`${adapterName(adapter.kind)} peers`}>
                <thead>
                    <tr>
                        <th scope='col'>Peer</th>
                        <th scope='col'>Interface</th>
                        <th scope='col'>Status</th>
                        <th scope='col'>Path</th>
                        <th scope='col'>Handshake</th>
                        <th scope='col'>Latency</th>
                    </tr>
                </thead>
                <tbody>
                    {peers.map((peer) => (
                        <PeerRow key={`${peer.interface ?? ''}/${peer.peerId}`} peer={peer} nowMs={nowMs} />
                    ))}
                </tbody>
            </table>
        </div>
    )
}

function AdapterFacts({ adapter }: { adapter: MeshAdapterReading }) {
    const summary = summarizePeers(adapter.peers)
    return (
        <InsightFacts
            facts={[
                { label: 'Peers', value: adapter.total ?? summary.total },
                { label: 'Online', value: summary.online },
                { label: 'Offline', value: summary.offline },
                { label: 'Status unknown', value: summary.unknown },
                { label: 'Direct', value: summary.direct },
                { label: 'Relayed', value: summary.relayed },
            ]}
        />
    )
}

function AdapterHeader({ adapter, nowMs }: { adapter: MeshAdapterReading; nowMs: number }) {
    return (
        <div className='insight-toolbar'>
            <h3 className='insight-subtitle'>{adapterName(adapter.kind)}</h3>
            {adapter.backendState && <StatePill view={backendStateView(adapter.backendState)} />}
            {adapter.interfaces.map(({ name, peerCount }) => (
                <InsightPill key={name} tone='muted' title='WireGuard interface'>
                    {name}
                    {peerCount !== undefined && ` · ${peerCount}`}
                </InsightPill>
            ))}
            {adapter.collectedAt && (
                <span className='insight-count'>last good read {formatSince(adapter.collectedAt, nowMs)}</span>
            )}
        </div>
    )
}

function AdapterView({ adapter, nowMs }: { adapter: MeshAdapterReading; nowMs: number }) {
    const unlisted = unlistedPeers(adapter)
    const delivers = adapter.status === 'ok' || adapter.status === 'stale'
    return (
        <section className='insight-stack' aria-label={adapterName(adapter.kind)}>
            <AdapterHeader adapter={adapter} nowMs={nowMs} />
            <SourceStatusNotice status={adapter.status} subject={`${adapterName(adapter.kind)} peers`} />
            {delivers && <AdapterFacts adapter={adapter} />}
            {delivers && adapter.peers.length > 0 && <PeerTable adapter={adapter} nowMs={nowMs} />}
            {delivers && adapter.peers.length === 0 && (
                <InsightNotice tone='info' title='No peers'>
                    The client reported no peers.
                </InsightNotice>
            )}
            {unlisted > 0 && (
                <InsightNotice tone='info' title={`${unlisted} more peers are not in this list`}>
                    The agent bounds the list. The total it counted is {adapter.total}.
                </InsightNotice>
            )}
            {adapter.skippedPeers > 0 && (
                <InsightNotice tone='warn' title={`${adapter.skippedPeers} peers could not be read`}>
                    These entries did not match the contract and are left out.
                </InsightNotice>
            )}
        </section>
    )
}

/**
 * VPN and mesh peers of a node: for every enabled client the peers with their path (direct or relayed), the
 * freshness of the handshake and, when measured, the latency. A missing client, a refused read and a stale result
 * are shown as what they are. The inventory is opt-in, so a host that has it switched off gets the setting to
 * change. No key, endpoint or address is ever part of the data.
 * @param props.sections The `meshVpn` section of the node.
 * @param props.capabilities Capability view of the node, which tells the `allow_vpn_inventory` policy flag apart from a host that never reported.
 * @param props.nowMs Time of this render, for the ages.
 */
export default function MeshVpnPanel({ sections, nowMs, capabilities, local }: SectionPanelProps) {
    const reading = readMeshVpn(sections.meshVpn)
    const gap = explainMissingSection({
        section: sections.meshVpn,
        capability: 'vpnInventory',
        flag: readPolicyFlag(capabilities, 'vpnInventory'),
        subject: 'VPN inventory',
        deniedHint: 'The agent is not allowed to read the VPN clients of this host. Run it with the access they need.',
        unsupportedHint: 'No supported VPN client (WireGuard or Tailscale) is available on this host.',
        localAgent: localAgentOf(local),
    })
    if (gap) return <SectionGapNotice explanation={gap} />
    if (reading === undefined) {
        return (
            <InsightNotice tone='warn' title='The VPN report could not be read'>
                The host sent data that does not match the contract of the section.
            </InsightNotice>
        )
    }
    if (reading.adapters.length === 0) {
        return (
            <InsightNotice tone='info' title='No VPN client is enabled'>
                The inventory is on, but no adapter is configured in the agent. Enable wireguard or tailscale in the vpn
                table of config.toml.
                {local && (
                    <>
                        {' '}
                        <AgentSettingsLink group='network' />
                    </>
                )}
            </InsightNotice>
        )
    }
    return (
        <div className='insight-stack'>
            {reading.adapters.map((adapter) => (
                <AdapterView key={adapter.kind} adapter={adapter} nowMs={nowMs} />
            ))}
            {reading.skippedAdapters > 0 && (
                <InsightNotice tone='warn' title={`${reading.skippedAdapters} adapters could not be read`}>
                    These entries did not match the contract and are left out.
                </InsightNotice>
            )}
        </div>
    )
}
