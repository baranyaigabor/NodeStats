'use client'

import type { ServiceMapComparison, ServiceMapSnapshotSummary } from '@fullstack-starter/shared'
import { InsightFacts, InsightNotice } from '../insights/InsightParts'
import { formatDateTime } from '../insights/insight-format'
import type { NodeResource } from '../insights/use-node-resource'
import { describeEdge, hasDifferences, nodeTitle, type CompareOverlay } from './map-model'

const NO_BASE = ''

function snapshotLabel(snapshot: ServiceMapSnapshotSummary): string {
    const when = formatDateTime(snapshot.collectedAt ?? snapshot.receivedAt)
    return `${when} · ${snapshot.nodeCount} nodes, ${snapshot.edgeCount} edges${snapshot.partial ? ' · partial' : ''}`
}

function ComparisonResult({ comparison, overlay }: { comparison: ServiceMapComparison; overlay: CompareOverlay }) {
    return (
        <div className='insight-stack'>
            <InsightFacts
                facts={[
                    { label: 'Nodes added', value: comparison.nodes.added.length },
                    { label: 'Nodes removed', value: comparison.nodes.removed.length },
                    { label: 'Nodes changed', value: comparison.nodes.changed.length },
                    { label: 'Edges added', value: comparison.edges.added.length },
                    { label: 'Edges removed', value: comparison.edges.removed.length },
                ]}
            />
            {overlay.skippedEngines.length > 0 && (
                <InsightNotice tone='warn' title='Some engines were not compared'>
                    {overlay.skippedEngines.join(', ')} could not be read in one of the two topologies, so what belongs
                    to it is neither added nor removed.
                </InsightNotice>
            )}
            {!hasDifferences(overlay) && (
                <InsightNotice tone='info' title='No difference'>
                    The topology is the same as in the snapshot. Traffic and instances are not compared.
                </InsightNotice>
            )}
            {overlay.removedNodes.length > 0 && (
                <section aria-label='Removed nodes' className='insight-stack'>
                    <h4 className='insight-subtitle'>Removed nodes</h4>
                    <ul className='map-connections'>
                        {overlay.removedNodes.map((node) => (
                            <li key={node.id}>
                                {nodeTitle(node)} <span className='insight-mono insight-muted'>{node.id}</span>
                            </li>
                        ))}
                    </ul>
                </section>
            )}
            {overlay.removedEdges.length > 0 && (
                <section aria-label='Removed edges' className='insight-stack'>
                    <h4 className='insight-subtitle'>Removed edges</h4>
                    <ul className='map-connections'>
                        {overlay.removedEdges.map((edge) => (
                            <li key={describeEdge(edge)} className='insight-mono'>
                                {describeEdge(edge)}
                            </li>
                        ))}
                    </ul>
                </section>
            )}
        </div>
    )
}

/**
 * Compares the current topology with an earlier one. The viewer picks a stored snapshot, the graph marks what is new
 * and what changed, and the list names what is gone, because a removed node is not part of the current graph. Engines
 * that could not be read on both sides are named and skipped, never counted as removed.
 * @param props.snapshots The stored earlier topologies.
 * @param props.baseId The snapshot to compare with, empty for none.
 * @param props.onBase Called with a snapshot id, or an empty string to stop comparing.
 * @param props.comparison The comparison resource, `undefined` while none is selected.
 * @param props.overlay The overlay built from the comparison.
 */
export default function ServiceMapCompare({
    snapshots,
    baseId,
    onBase,
    comparison,
    overlay,
}: {
    snapshots: NodeResource<ServiceMapSnapshotSummary[]>
    baseId: string
    onBase: (id: string) => void
    comparison: NodeResource<ServiceMapComparison> | undefined
    overlay: CompareOverlay
}) {
    const list = snapshots.value ?? []
    return (
        <section className='insight-stack' aria-label='Compare with an earlier topology'>
            <div className='insight-toolbar'>
                <label className='insight-subtitle' htmlFor='map-compare-base'>
                    Compare with
                </label>
                <select
                    id='map-compare-base'
                    className='insight-select'
                    value={baseId}
                    disabled={list.length === 0}
                    onChange={(event) => onBase(event.target.value)}
                >
                    <option value={NO_BASE}>{list.length === 0 ? 'No earlier topology stored' : 'Current only'}</option>
                    {list.map((snapshot) => (
                        <option key={snapshot.id} value={snapshot.id}>
                            {snapshotLabel(snapshot)}
                        </option>
                    ))}
                </select>
            </div>
            {snapshots.status === 'error' && (
                <InsightNotice tone='warn' title='The stored topologies could not be read'>
                    {snapshots.error}
                </InsightNotice>
            )}
            {comparison?.status === 'loading' && (
                <p className='insight-muted' role='status'>
                    Comparing…
                </p>
            )}
            {comparison?.status === 'error' && (
                <InsightNotice tone='warn' title='The comparison could not be read'>
                    {comparison.error}
                </InsightNotice>
            )}
            {comparison?.value && <ComparisonResult comparison={comparison.value} overlay={overlay} />}
        </section>
    )
}
