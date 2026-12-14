'use client'

import { useState } from 'react'
import { LuX } from 'react-icons/lu'
import { type BenchmarkComparedRun } from '@fullstack-starter/shared'
import { comparisonGroups, differenceNotes, incomparableMessage, ioModeText, settingsSummary } from './benchmark-model'
import { type BenchmarkPeer } from './benchmark-client'
import { type BenchmarkComparisonController } from './useBenchmarkComparison'

function runLabel(run: BenchmarkComparedRun): string {
    const when = run.finishedAt ? new Date(run.finishedAt).toLocaleString() : 'unfinished'
    return `${run.nodeName} · ${when}`
}

function PeerPicker({
    peers,
    message,
    onAdd,
}: {
    peers: readonly BenchmarkPeer[]
    message: string
    onAdd: (peerId: string) => Promise<void>
}) {
    const [peerId, setPeerId] = useState('')
    const [busy, setBusy] = useState(false)
    if (peers.length === 0) return null
    return (
        <div className='flex flex-wrap items-center gap-2 text-xs'>
            <label className='inline-flex items-center gap-2'>
                <span className='text-muted-foreground'>Add the latest result of another host</span>
                <select
                    value={peerId}
                    onChange={(event) => setPeerId(event.target.value)}
                    className='h-7 rounded-lg border border-[#33353e] bg-[#1d1f25] px-2 text-xs'
                >
                    <option value=''>Choose a host…</option>
                    {peers.map((peer) => (
                        <option key={peer.id} value={peer.id}>
                            {peer.name}
                        </option>
                    ))}
                </select>
            </label>
            <button
                type='button'
                disabled={!peerId || busy}
                onClick={() => {
                    setBusy(true)
                    void onAdd(peerId).finally(() => setBusy(false))
                }}
                className='h-7 rounded-lg border border-[#33353e] bg-[#1d1f25] px-2.5 text-xs transition-colors hover:bg-[#23252c] disabled:opacity-50'
            >
                Add
            </button>
            {message && (
                <span role='status' className='text-amber-200'>
                    {message}
                </span>
            )}
        </div>
    )
}

/**
 * Compares the results of the selected runs, within this host or across hosts. Only results of one test
 * version are drawn: any other selection says why it is not comparable and draws nothing. The settings of
 * every run stay visible next to the chart.
 * @param controller The selection and the comparison read from the server.
 */
export default function BenchmarkComparison({ controller }: { controller: BenchmarkComparisonController }) {
    const { selected, comparison, peers, peerMessage, remove, clear, addPeerRun } = controller
    const ready = comparison.status === 'ready' ? comparison.comparison : null
    const groups = ready?.comparable ? comparisonGroups(ready) : []
    const labels = new Map((ready?.runs ?? []).map((run) => [run.runId, runLabel(run)]))
    return (
        <div className='grid gap-3 border-t border-[#262830] px-3.5 py-3' data-testid='benchmark-comparison'>
            <div className='flex flex-wrap items-center justify-between gap-2'>
                <h3 className='text-xs font-semibold tracking-tight text-foreground'>Comparison</h3>
                {selected.length > 0 && (
                    <button
                        type='button'
                        onClick={clear}
                        className='text-xs text-muted-foreground hover:text-foreground'
                    >
                        Clear selection
                    </button>
                )}
            </div>
            {selected.length === 0 && (
                <p className='text-xs text-muted-foreground'>
                    Tick two or more successful runs of the same test version to compare them.
                </p>
            )}
            {ready && (
                <ul className='flex flex-wrap gap-1.5' aria-label='Compared runs'>
                    {ready.runs.map((run) => (
                        <li
                            key={run.runId}
                            className='inline-flex items-center gap-1.5 rounded-full border border-[#33353e] bg-[#1d1f25] py-0.5 pr-1 pl-2.5 text-[11px]'
                        >
                            <span>{runLabel(run)}</span>
                            {run.note && <span className='text-amber-200'>{run.note}</span>}
                            <button
                                type='button'
                                aria-label={`Remove ${runLabel(run)} from the comparison`}
                                onClick={() => remove(run.runId)}
                                className='rounded-full p-0.5 hover:bg-[#2b2d35]'
                            >
                                <LuX className='size-3' aria-hidden='true' />
                            </button>
                        </li>
                    ))}
                </ul>
            )}
            {comparison.status === 'loading' && (
                <p role='status' className='text-xs text-muted-foreground'>
                    Comparing…
                </p>
            )}
            {comparison.status === 'error' && (
                <p role='alert' className='text-xs text-rose-300'>
                    {comparison.message}
                </p>
            )}
            {ready && incomparableMessage(ready) && (
                <p role='status' data-testid='benchmark-incomparable' className='text-xs text-amber-200'>
                    {incomparableMessage(ready)}
                </p>
            )}
            {ready?.comparable && (
                <>
                    <p className='text-xs text-muted-foreground'>Test version {ready.testVersion}</p>
                    {differenceNotes(ready).map((note) => (
                        <p key={note} className='text-xs text-amber-200'>
                            {note}
                        </p>
                    ))}
                    <div className='grid gap-3' data-testid='benchmark-chart'>
                        {groups.map((group) => (
                            <figure key={group.key} className='grid gap-1' aria-label={group.title}>
                                <figcaption className='text-[11px] font-medium text-foreground'>
                                    {group.title}
                                    <span className='ml-1.5 font-normal text-muted-foreground'>
                                        {group.direction === 'higherIsBetter'
                                            ? 'higher is better'
                                            : group.direction === 'lowerIsBetter'
                                              ? 'lower is better'
                                              : ''}
                                    </span>
                                </figcaption>
                                {group.bars.map((bar) => (
                                    <div
                                        key={bar.runId}
                                        className='grid grid-cols-[minmax(0,12rem)_1fr_auto] items-center gap-2 text-[11px]'
                                    >
                                        <span className='truncate text-muted-foreground'>
                                            {labels.get(bar.runId) ?? bar.runId}
                                        </span>
                                        <div className='h-2 overflow-hidden rounded-full bg-[#23252c]'>
                                            <div
                                                data-best={bar.best}
                                                className={`h-full rounded-full ${bar.best ? 'bg-emerald-400' : 'bg-primary/70'}`}
                                                style={{ width: `${bar.widthPercent}%` }}
                                            />
                                        </div>
                                        <span className='tabular-nums'>
                                            {bar.text}
                                            {bar.best && <span className='ml-1 text-emerald-300'>best</span>}
                                        </span>
                                    </div>
                                ))}
                            </figure>
                        ))}
                    </div>
                </>
            )}
            {ready && (
                <table
                    aria-label='Settings of the compared runs'
                    className='w-full border-collapse text-left text-[11px]'
                >
                    <thead className='text-muted-foreground'>
                        <tr>
                            <th scope='col' className='py-1 pr-2 font-medium'>
                                Run
                            </th>
                            <th scope='col' className='py-1 pr-2 font-medium'>
                                Test
                            </th>
                            <th scope='col' className='py-1 font-medium'>
                                Settings
                            </th>
                        </tr>
                    </thead>
                    <tbody>
                        {ready.runs.map((run) => (
                            <tr key={run.runId} className='border-t border-[#22242a] align-top'>
                                <td className='py-1 pr-2'>{runLabel(run)}</td>
                                <td className='py-1 pr-2 tabular-nums'>{run.testVersion ?? '—'}</td>
                                <td className='py-1 text-muted-foreground'>
                                    {run.hasResult ? settingsSummary(run.settings) : 'No result'}
                                    {run.ioMode && <span> · {ioModeText(run.ioMode)}</span>}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
            <PeerPicker peers={peers} message={peerMessage} onAdd={addPeerRun} />
        </div>
    )
}
