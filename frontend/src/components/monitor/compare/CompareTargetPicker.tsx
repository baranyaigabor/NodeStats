'use client'

import { useMemo, useState } from 'react'
import { COMPARE_MAX_TARGETS, type MonitorNode, type MonitorWorkload } from '@fullstack-starter/shared'
import { LuSearch } from 'react-icons/lu'
import type { CompareTarget } from './compare-link'
import { isSelected, workloadDisplayName } from './compare-selection'

interface NodeEntry {
    readonly node: MonitorNode
    readonly nodeMatches: boolean
    readonly workloads: readonly MonitorWorkload[]
}

function matches(text: string, needle: string): boolean {
    return text.toLowerCase().includes(needle)
}

function filterNodes(nodes: readonly MonitorNode[], query: string): NodeEntry[] {
    const needle = query.trim().toLowerCase()
    return nodes.flatMap((node) => {
        const workloads = node.workloads ?? []
        if (!needle) return [{ node, nodeMatches: true, workloads }]
        const nodeMatches = matches(node.name, needle)
        const own = workloads.filter((workload) => matches(workloadDisplayName(workload), needle))
        return nodeMatches || own.length ? [{ node, nodeMatches, workloads: nodeMatches ? workloads : own }] : []
    })
}

/**
 * Multi-select of the nodes and workloads of the signed-in account. Selecting never loads data by itself; the
 * parent turns the selection into the link, and the link drives the requests.
 * @param props.nodes Nodes of the account.
 * @param props.targets Current selection.
 * @param props.onToggle Called when a node or workload is ticked or unticked.
 */
export default function CompareTargetPicker({
    nodes,
    targets,
    onToggle,
}: {
    nodes: readonly MonitorNode[]
    targets: readonly CompareTarget[]
    onToggle: (target: CompareTarget) => void
}) {
    const [query, setQuery] = useState('')
    const entries = useMemo(() => filterNodes(nodes, query), [nodes, query])
    const full = targets.length >= COMPARE_MAX_TARGETS
    const blocked = (target: CompareTarget) => full && !isSelected(targets, target)

    return (
        <section className='compare-picker' aria-label='Nodes and workloads to compare'>
            <div className='compare-picker-head'>
                <label className='compare-search'>
                    <LuSearch aria-hidden='true' />
                    <span className='sr-only'>Filter nodes and workloads</span>
                    <input
                        type='search'
                        value={query}
                        placeholder='Filter nodes and workloads'
                        maxLength={80}
                        onChange={(event) => setQuery(event.target.value)}
                    />
                </label>
                <span className='compare-count' role='status'>
                    {targets.length} of {COMPARE_MAX_TARGETS} selected
                </span>
            </div>
            {entries.length === 0 ? (
                <p className='compare-muted'>
                    {nodes.length ? 'Nothing matches this filter.' : 'This account has no nodes yet.'}
                </p>
            ) : (
                <ul className='compare-nodes'>
                    {entries.map(({ node, workloads }) => {
                        const nodeTarget = { nodeId: node.id }
                        return (
                            <li key={node.id}>
                                <label className='compare-option'>
                                    <input
                                        type='checkbox'
                                        checked={isSelected(targets, nodeTarget)}
                                        disabled={blocked(nodeTarget)}
                                        onChange={() => onToggle(nodeTarget)}
                                    />
                                    <span>{node.name}</span>
                                    <small>{node.platform}</small>
                                </label>
                                {workloads.length > 0 && (
                                    <details open={Boolean(query.trim())}>
                                        <summary>
                                            {workloads.length} workload{workloads.length === 1 ? '' : 's'}
                                        </summary>
                                        <ul>
                                            {workloads.map((workload) => {
                                                const target = { nodeId: node.id, workloadId: workload.id }
                                                return (
                                                    <li key={workload.id}>
                                                        <label className='compare-option'>
                                                            <input
                                                                type='checkbox'
                                                                checked={isSelected(targets, target)}
                                                                disabled={blocked(target)}
                                                                onChange={() => onToggle(target)}
                                                            />
                                                            <span>{workloadDisplayName(workload)}</span>
                                                            <small>{workload.level ?? workload.kind}</small>
                                                        </label>
                                                    </li>
                                                )
                                            })}
                                        </ul>
                                    </details>
                                )}
                            </li>
                        )
                    })}
                </ul>
            )}
            {full && <p className='compare-muted'>A comparison holds at most {COMPARE_MAX_TARGETS} items.</p>}
        </section>
    )
}
