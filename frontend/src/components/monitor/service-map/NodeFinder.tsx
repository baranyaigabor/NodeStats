'use client'

import { useId, useMemo, useState } from 'react'
import { LuSearch } from 'react-icons/lu'
import type { PlacedNode } from './graph-layout'
import { findNodes, nodeSubtitle, nodeTitle } from './map-model'

/** Graphs with fewer nodes are read at a glance, so they get no finder. */
export const FINDER_MIN_NODES = 12
const MAX_RESULTS = 8

/**
 * Search box of a large service map. A graph of many nodes cannot be read at once, so the box lists the nodes whose
 * name, kind, namespace or id contain the words that were typed, and choosing one selects it and brings it into view.
 * @param props.nodes Placed nodes of the graph.
 * @param props.onFind Called with the node the user chose.
 */
export default function NodeFinder({
    nodes,
    onFind,
}: {
    nodes: readonly PlacedNode[]
    onFind: (placed: PlacedNode) => void
}) {
    const [query, setQuery] = useState('')
    const listId = useId()
    const found = useMemo(() => findNodes(nodes, query, MAX_RESULTS), [nodes, query])
    const searching = query.trim() !== ''
    return (
        <div className='map-finder' role='search'>
            <label className='insight-field'>
                <LuSearch aria-hidden='true' />
                <span className='sr-only'>Find a node</span>
                <input
                    type='search'
                    value={query}
                    placeholder={`Find one of ${nodes.length} nodes`}
                    aria-controls={listId}
                    onChange={(event) => setQuery(event.target.value)}
                />
            </label>
            <div id={listId} aria-live='polite'>
                {searching && found.total === 0 && <p className='insight-muted'>No node matches “{query.trim()}”.</p>}
                {found.total > 0 && (
                    <>
                        <p className='insight-muted'>
                            {found.total > found.matches.length
                                ? `Showing ${found.matches.length} of ${found.total} matching nodes. Type more to narrow them down.`
                                : `${found.total} matching ${found.total === 1 ? 'node' : 'nodes'}`}
                        </p>
                        <ul className='map-finder-results'>
                            {found.matches.map((placed) => (
                                <li key={placed.node.id}>
                                    <button type='button' onClick={() => onFind(placed)} title={placed.node.id}>
                                        <b>{nodeTitle(placed.node)}</b>
                                        <span>{nodeSubtitle(placed.node)}</span>
                                    </button>
                                </li>
                            ))}
                        </ul>
                    </>
                )}
            </div>
        </div>
    )
}
