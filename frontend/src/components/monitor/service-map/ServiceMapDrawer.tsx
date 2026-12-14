'use client'

import { LuX } from 'react-icons/lu'
import type { ServiceMapNode } from '@fullstack-starter/shared'
import { fmt } from '../data'
import { InsightFacts, InsightPill } from '../insights/InsightParts'
import { MISSING_VALUE } from '../sections/section-status-model'
import type { GraphLayout, PlacedEdge } from './graph-layout'
import { connectionsOf, nodeTitle, trafficParts, type CompareOverlay } from './map-model'
import { connectionsLabel } from './map-traffic'

const LISTED_INSTANCES = 20

function trafficSummary(placed: PlacedEdge, connections: ReadonlyMap<string, number>): string {
    const counted = connections.get(placed.key)
    const parts = trafficParts(placed.edge).map((part) =>
        part.unit === 'bytes' ? fmt(part.value, 'B') : `${part.value} ${part.unit}`,
    )
    if (counted !== undefined) parts.push(connectionsLabel(counted))
    if (parts.length === 0) return placed.edge.type === 'observed' ? 'no counts reported' : 'configured, not measured'
    return parts.join(' · ')
}

function ConnectionList({
    title,
    edges,
    layout,
    peer,
    connections,
    onSelect,
}: {
    title: string
    edges: readonly PlacedEdge[]
    layout: GraphLayout
    peer: 'from' | 'to'
    connections: ReadonlyMap<string, number>
    onSelect: (id: string) => void
}) {
    return (
        <section aria-label={title} className='insight-stack'>
            <h4 className='insight-subtitle'>
                {title} <span className='insight-count'>{edges.length}</span>
            </h4>
            {edges.length === 0 && <p className='insight-muted'>None.</p>}
            <ul className='map-connections'>
                {edges.map((placed) => {
                    const otherId = placed.edge[peer]
                    const other = layout.byId.get(otherId)?.node
                    const where = [placed.edge.protocol, placed.edge.port]
                        .filter((part) => part !== undefined)
                        .join('/')
                    return (
                        <li key={placed.key}>
                            <button type='button' className='insight-link' onClick={() => onSelect(otherId)}>
                                {other ? nodeTitle(other) : otherId}
                            </button>
                            <InsightPill tone={placed.edge.type === 'observed' ? 'ok' : 'muted'}>
                                {placed.edge.type}
                            </InsightPill>
                            {where && <span className='insight-mono insight-muted'>{where}</span>}
                            <span className='insight-count'>{trafficSummary(placed, connections)}</span>
                        </li>
                    )
                })}
            </ul>
        </section>
    )
}

function NodeFacts({ node, overlay }: { node: ServiceMapNode; overlay: CompareOverlay }) {
    return (
        <>
            <InsightFacts
                facts={[
                    { label: 'Kind', value: node.kind ?? MISSING_VALUE },
                    { label: 'Engine', value: node.engine ?? MISSING_VALUE },
                    { label: 'Cluster', value: node.cluster ?? MISSING_VALUE },
                    { label: 'Namespace', value: node.namespace ?? MISSING_VALUE },
                ]}
            />
            <p className='insight-mono insight-muted map-node-id'>{node.id}</p>
            {overlay.addedNodes.has(node.id) && <InsightPill tone='ok'>Added since the snapshot</InsightPill>}
            {overlay.changedNodes.has(node.id) && <InsightPill tone='warn'>Changed since the snapshot</InsightPill>}
        </>
    )
}

function Instances({ instances }: { instances: readonly string[] | undefined }) {
    const listed = instances ?? []
    return (
        <section aria-label='Instances' className='insight-stack'>
            <h4 className='insight-subtitle'>
                Instances <span className='insight-count'>{listed.length}</span>
            </h4>
            {listed.length === 0 && <p className='insight-muted'>No running instance reported.</p>}
            <ul className='map-connections'>
                {listed.slice(0, LISTED_INSTANCES).map((instance) => (
                    <li key={instance} className='insight-mono'>
                        {instance}
                    </li>
                ))}
            </ul>
            {listed.length > LISTED_INSTANCES && (
                <p className='insight-muted'>and {listed.length - LISTED_INSTANCES} more</p>
            )}
        </section>
    )
}

function Addresses({ addresses }: { addresses: ServiceMapNode['addresses'] }) {
    const listed = addresses ?? []
    if (listed.length === 0) return null
    return (
        <section aria-label='Addresses' className='insight-stack'>
            <h4 className='insight-subtitle'>Addresses</h4>
            <ul className='map-connections'>
                {listed.map(({ network, address }) => (
                    <li key={`${network}/${address}`} className='insight-mono'>
                        {address} <span className='insight-muted'>in {network}</span>
                    </li>
                ))}
            </ul>
        </section>
    )
}

/**
 * Details of the selected node: where it belongs, its instances and addresses (an address always with its network),
 * and its connections with the type of every edge and the traffic, which appears only where a measured source
 * reported it. A neighbor in the list selects that node.
 * @param props.layout The layout of the graph.
 * @param props.nodeId The selected node.
 * @param props.overlay Marks of a comparison.
 * @param props.connections Established connections of the observed edges, keyed by edge identity.
 * @param props.onSelect Called with a neighbor to open.
 * @param props.onClose Called when the viewer closes the drawer.
 */
export default function ServiceMapDrawer({
    layout,
    nodeId,
    overlay,
    connections,
    onSelect,
    onClose,
}: {
    layout: GraphLayout
    nodeId: string
    overlay: CompareOverlay
    connections: ReadonlyMap<string, number>
    onSelect: (id: string) => void
    onClose: () => void
}) {
    const node = layout.byId.get(nodeId)?.node
    if (node === undefined) return null
    const { incoming, outgoing } = connectionsOf(layout, nodeId)
    return (
        <aside
            className='map-drawer'
            aria-label={`Details of ${nodeTitle(node)}`}
            onKeyDown={(event) => event.key === 'Escape' && onClose()}
        >
            <header>
                <h3>{nodeTitle(node)}</h3>
                <button type='button' className='insight-link' aria-label='Close details' onClick={onClose}>
                    <LuX aria-hidden='true' />
                </button>
            </header>
            <NodeFacts node={node} overlay={overlay} />
            <Instances instances={node.instances} />
            <Addresses addresses={node.addresses} />
            <ConnectionList
                title='Outgoing'
                edges={outgoing}
                layout={layout}
                peer='to'
                connections={connections}
                onSelect={onSelect}
            />
            <ConnectionList
                title='Incoming'
                edges={incoming}
                layout={layout}
                peer='from'
                connections={connections}
                onSelect={onSelect}
            />
        </aside>
    )
}
