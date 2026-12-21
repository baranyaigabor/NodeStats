'use client'

import { useMemo, useState } from 'react'
import type { NodeServiceMap } from '@fullstack-starter/shared'
import type { SectionPanelProps } from '../sections/section-types'
import { InsightFacts, InsightNotice, InsightPill } from '../insights/InsightParts'
import { formatDateTime, formatSince } from '../insights/insight-format'
import { readPolicyFlag, type PolicyFlag } from '../insights/opt-in'
import { useNodeResource } from '../insights/use-node-resource'
import { AgentSettingsLink } from '@/components/desktop/AgentSettingsLink'
import ServiceMapCompare from './ServiceMapCompare'
import ServiceMapDrawer from './ServiceMapDrawer'
import ServiceMapGraph from './ServiceMapGraph'
import { layoutGraph } from './graph-layout'
import { readComparison, readServiceMap, readSnapshots } from './map-client'
import {
    EMPTY_OVERLAY,
    MAP_STATE_VIEWS,
    buildOverlay,
    countGraph,
    describeEmptyMap,
    engineViews,
    isCurrentMap,
    unreadableEngines,
} from './map-model'
import { readServiceMapSection } from './map-sections'
import { describeTraffic, readTraffic, type TrafficReading } from './map-traffic'
import TrafficSummary from './TrafficSummary'
import './service-map.css'

const NO_BASE = ''

function Header({ map, nowMs }: { map: NodeServiceMap; nowMs: number }) {
    const state = MAP_STATE_VIEWS[map.state]
    const counts = map.graph ? countGraph(map.graph.nodes, map.graph.edges) : undefined
    const collectedAt = map.freshness?.collectedAt ?? map.freshness?.receivedAt
    return (
        <>
            <div className='insight-toolbar'>
                <InsightPill tone={state.tone} title={state.detail}>
                    {state.label}
                </InsightPill>
                {map.partial && (
                    <InsightPill
                        tone='warn'
                        title='The graph is bounded or an engine is missing, so an absent node is not necessarily gone.'
                    >
                        Partial
                    </InsightPill>
                )}
                {engineViews(map.engines).map((engine) => (
                    <InsightPill key={engine.key} tone={engine.tone} title={`Access to ${engine.label}`}>
                        {engine.label}: {engine.status ?? 'unknown'}
                    </InsightPill>
                ))}
                {collectedAt && (
                    <span className='insight-count' title={formatDateTime(collectedAt)}>
                        collected {formatSince(collectedAt, nowMs)}
                    </span>
                )}
            </div>
            {counts && (
                <InsightFacts
                    facts={[
                        { label: 'Nodes', value: counts.nodes },
                        { label: 'Configured edges', value: counts.configured },
                        { label: 'Observed edges', value: counts.observed },
                    ]}
                />
            )}
        </>
    )
}

function MapNotices({
    map,
    traffic,
    flag,
    local,
}: {
    map: NodeServiceMap
    traffic: TrafficReading | undefined
    flag: PolicyFlag
    local: boolean
}) {
    const state = MAP_STATE_VIEWS[map.state]
    const holes = unreadableEngines(map.engines)
    const window = map.graph?.trafficWindow
    const hasObserved = map.graph?.edges.some((edge) => edge.type === 'observed') === true
    const note = map.graph
        ? describeTraffic({ traffic, flag, hasObserved, hasEdges: map.graph.edges.length > 0, local })
        : undefined
    return (
        <>
            {map.graph && !isCurrentMap(map) && (
                <InsightNotice
                    tone={state.tone === 'danger' ? 'danger' : 'warn'}
                    title={`Last known topology: ${state.label.toLowerCase()}`}
                >
                    {state.detail}
                </InsightNotice>
            )}
            {holes.length > 0 && (
                <InsightNotice tone='warn' title='Some engines contribute no nodes'>
                    {holes.map((engine) => `${engine.label} (${engine.status ?? 'unknown'})`).join(', ')}. The graph has
                    no nodes from them. This is a missing source and not an empty map.
                </InsightNotice>
            )}
            {window && hasObserved && (
                <InsightNotice tone='info' title='Observed traffic'>
                    Counts cover {formatDateTime(window.from)} to {formatDateTime(window.to)}. An edge without counts
                    has no measurement and is not a zero.
                </InsightNotice>
            )}
            {note && (
                <InsightNotice tone={note.tone} title={note.title}>
                    {note.detail}
                    {note.settings && (
                        <>
                            {' '}
                            <AgentSettingsLink group={note.settings} />
                        </>
                    )}
                </InsightNotice>
            )}
            {traffic?.access === 'available' && traffic.summary && <TrafficSummary summary={traffic.summary} />}
        </>
    )
}

function Legend() {
    return (
        <ul className='map-legend' aria-label='Legend'>
            <li>
                <span className='map-swatch' data-type='configured' aria-hidden='true' />
                Configured: from the topology
            </li>
            <li>
                <span className='map-swatch' data-type='observed' aria-hidden='true' />
                Observed: from established connections or measured traffic
            </li>
            <li>
                <span className='map-swatch' data-type='errors' aria-hidden='true' />
                Errors reported
            </li>
        </ul>
    )
}

function MapBody({ map, nodeId, active }: { map: NodeServiceMap; nodeId: string; active: boolean }) {
    const graph = map.graph
    const layout = useMemo(() => layoutGraph(graph?.nodes ?? [], graph?.edges ?? []), [graph])
    const [selectedId, setSelectedId] = useState<string | undefined>(undefined)
    const [baseId, setBaseId] = useState(NO_BASE)
    const serverBacked = map.snapshotId !== null
    const snapshots = useNodeResource(['service-map-snapshots', nodeId], (signal) => readSnapshots(nodeId, signal), {
        enabled: active && serverBacked,
    })
    const comparison = useNodeResource(
        ['service-map-compare', nodeId, baseId],
        (signal) => readComparison(nodeId, baseId, signal),
        { enabled: active && serverBacked && baseId !== NO_BASE },
    )
    const overlay = useMemo(
        () => (baseId !== NO_BASE && comparison.value ? buildOverlay(comparison.value) : EMPTY_OVERLAY),
        [baseId, comparison.value],
    )
    if (graph === null) return null
    if (graph.nodes.length === 0) {
        const note = describeEmptyMap(map)
        return (
            <InsightNotice tone='info' title={note.title}>
                {note.detail}
            </InsightNotice>
        )
    }
    return (
        <div className='map-layout'>
            <div className='insight-stack'>
                <ServiceMapGraph
                    key={`${layout.width}x${layout.height}`}
                    layout={layout}
                    selectedId={selectedId}
                    onSelect={setSelectedId}
                    overlay={overlay}
                    lastKnown={!isCurrentMap(map)}
                />
                <Legend />
                {layout.danglingEdges > 0 && (
                    <InsightNotice tone='warn' title={`${layout.danglingEdges} edges point at unknown nodes`}>
                        They are left out of the picture.
                    </InsightNotice>
                )}
                {serverBacked && (
                    <ServiceMapCompare
                        snapshots={snapshots}
                        baseId={baseId}
                        onBase={setBaseId}
                        comparison={baseId === NO_BASE ? undefined : comparison}
                        overlay={overlay}
                    />
                )}
            </div>
            {selectedId !== undefined && (
                <ServiceMapDrawer
                    layout={layout}
                    nodeId={selectedId}
                    overlay={overlay}
                    onSelect={setSelectedId}
                    onClose={() => setSelectedId(undefined)}
                />
            )}
        </div>
    )
}

function NoGraph({ map }: { map: NodeServiceMap }) {
    const state = MAP_STATE_VIEWS[map.state]
    return (
        <InsightNotice
            tone={state.tone === 'danger' ? 'danger' : 'info'}
            title={`No service map: ${state.label.toLowerCase()}`}
        >
            {state.detail} No topology is known, so nothing is drawn. This is not an empty map.
        </InsightNotice>
    )
}

/**
 * The service map of a node: a topology graph of containers, pods and services from the Docker networks and the
 * Kubernetes services. Configured and observed edges look different, traffic and error counts appear only where a
 * measured source reported them, the opt-in sample of established connections says what it could and could not
 * attribute, and a missing or denied engine is stated and never drawn as an empty map. The graph
 * has pan, zoom and keyboard navigation, a drawer with the details of a node, and a comparison with an earlier
 * topology. The canonical graph comes from the server. When the server cannot be read, the live report of the agent
 * is drawn instead. The local desktop machine is not a node of a server, so there the live report is all there is:
 * nothing is read from the server and no comparison is offered.
 * @param props.sections The `serviceMap` section of the node.
 * @param props.capabilities Capability view of the node, which tells the traffic summary policy flag apart from a host that never reported.
 * @param props.nodeId Node the panel belongs to.
 * @param props.nowMs Time of this render, for the ages.
 * @param props.active Whether the workspace is visible, the server data is read only then.
 * @param props.local Whether the node is the local desktop machine.
 */
export default function ServiceMapPanel({ sections, nodeId, nowMs, active, local, capabilities }: SectionPanelProps) {
    const stored = useNodeResource(['service-map', nodeId], (signal) => readServiceMap(nodeId, signal), {
        enabled: active && !local,
    })
    const live = useMemo(() => readServiceMapSection(sections.serviceMap), [sections.serviceMap])
    const map = stored.value ?? live
    const traffic = useMemo(() => (map ? readTraffic(map) : undefined), [map])
    const flag = readPolicyFlag(capabilities, 'trafficSummary')
    return (
        <div className='insight-stack'>
            {stored.status === 'error' && (
                <InsightNotice tone='warn' title='The stored service map could not be read'>
                    {stored.error} {live ? 'Showing the live report of the agent.' : ''}
                </InsightNotice>
            )}
            {stored.failure && (
                <InsightNotice tone='warn' title='The service map could not be refreshed'>
                    {stored.failure} Showing the last answer.
                </InsightNotice>
            )}
            {local && (
                <InsightNotice tone='info' title='The server keeps no map of this machine'>
                    The topology is the report of the agent, so there are no stored maps to compare with.
                </InsightNotice>
            )}
            {!local && stored.status === 'loading' && map === undefined && (
                <p className='insight-muted' role='status'>
                    Loading the service map…
                </p>
            )}
            {map && <Header map={map} nowMs={nowMs} />}
            {map && <MapNotices map={map} traffic={traffic} flag={flag} local={local === true} />}
            {map && map.graph === null && <NoGraph map={map} />}
            {map && <MapBody key={nodeId} map={map} nodeId={nodeId} active={active} />}
        </div>
    )
}
