'use client'
import { useState } from 'react'
import type { Incident } from '../desktop/alert-inbox'
import { fmt, online, type NodeInfo } from './data'
export default function Fleet({
    nodes,
    select,
    availability,
    inbox = [],
    loading,
}: {
    inbox?: Incident[]
    loading: boolean
    availability: (id: string) => void
    nodes: NodeInfo[]
    select: (id: string) => void
}) {
    const [query, setQuery] = useState('')
    const [platform, setPlatform] = useState('')
    const [state, setState] = useState('')
    const [page, setPage] = useState(0)
    const activeCounts = new Map<string, number>()
    for (const incident of inbox)
        if (incident.status === 'firing') activeCounts.set(incident.id, (activeCounts.get(incident.id) ?? 0) + 1)
    const search = query.trim().toLowerCase()
    const matching = nodes
        .map((node) => {
            const connected = online(node.lastSeen, node.refreshIntervalMs)
            const status = connected ? 'Online' : node.lastSeen ? 'Offline' : 'Paired'
            const fresh = connected && online(node.sampleAt ?? null, node.refreshIntervalMs)
            return { node, status, fresh }
        })
        .filter(
            ({ node, status, fresh }) =>
                (!platform || node.platform === platform) &&
                (!state ||
                    (state === 'offline' ? status === 'Offline' : fresh && (node.utilization?.cpu ?? -1) >= 80)) &&
                (!search ||
                    [node.name, node.hostname, ...(node.workloads ?? []).map((w) => w.name)].some((v) =>
                        v?.toLowerCase().includes(search),
                    )),
        )
    const currentPage = Math.min(page, Math.max(0, Math.ceil(matching.length / 50) - 1))
    return (
        <section className='motion-view space-y-4'>
            <h1>Fleet overview</h1>
            <div className='flex flex-wrap gap-2'>
                <input
                    aria-label='Search hosts or workloads'
                    className='outline-btn'
                    placeholder='Search hosts or workloads'
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                />
                <select
                    aria-label='Platform'
                    className='outline-btn'
                    value={platform}
                    onChange={(e) => setPlatform(e.target.value)}
                >
                    <option value=''>All platforms</option>
                    {[...new Set(nodes.map((n) => n.platform))].sort().map((p) => (
                        <option key={p}>{p}</option>
                    ))}
                </select>
                <select
                    aria-label='Host status'
                    className='outline-btn'
                    value={state}
                    onChange={(e) => setState(e.target.value)}
                >
                    <option value=''>All hosts</option>
                    <option value='offline'>Offline</option>
                    <option value='busy'>Busy (CPU ≥ 80%)</option>
                </select>
            </div>
            <div className='overflow-x-auto'>
                <table className='w-full text-left text-sm'>
                    <thead>
                        <tr>
                            {[
                                'Host',
                                'Platform',
                                'Status',
                                'CPU',
                                'Memory',
                                'Temperature',
                                'Workloads',
                                'Firing alerts',
                                'Last sample',
                                'Availability',
                            ].map((h) => (
                                <th key={h} className='p-2'>
                                    {h}
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {matching.slice(currentPage * 50, (currentPage + 1) * 50).map(({ node: n, status, fresh }) => (
                            <tr key={n.id} className='border-t border-border'>
                                <td className='p-2'>
                                    <button className='text-primary' onClick={() => select(n.id)}>
                                        {n.name}
                                    </button>
                                </td>
                                <td>{n.platform}</td>
                                <td>{status}</td>
                                <td>{fmt(fresh ? n.utilization?.cpu : null, '%')}</td>
                                <td>{fmt(fresh ? n.utilization?.memory : null, '%')}</td>
                                <td>
                                    {fmt(fresh ? n.readings?.temperature?.value : null, n.readings?.temperature?.unit)}
                                </td>
                                <td>{n.workloads?.length ?? '—'}</td>
                                <td>{activeCounts.get(n.id) ?? 0}</td>
                                <td>{n.sampleAt ? new Date(n.sampleAt).toLocaleString() : '—'}</td>
                                <td>
                                    <button className='text-primary' onClick={() => availability(n.id)}>
                                        View history
                                    </button>
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
            {loading && <p role='status'>Loading fleet hosts…</p>}
            {!loading && !matching.length && (
                <p>{nodes.length ? 'No matching hosts.' : 'No hosts in this workspace.'}</p>
            )}
            {matching.length > 50 && (
                <div className='flex items-center gap-2'>
                    <button className='outline-btn' disabled={!currentPage} onClick={() => setPage(currentPage - 1)}>
                        Previous
                    </button>
                    Page {currentPage + 1} of {Math.ceil(matching.length / 50)}
                    <button
                        className='outline-btn'
                        disabled={(currentPage + 1) * 50 >= matching.length}
                        onClick={() => setPage(currentPage + 1)}
                    >
                        Next
                    </button>
                </div>
            )}
        </section>
    )
}
