'use client'

import { describeHistoryResolution } from '@fullstack-starter/shared'
import { fmt } from '../data'
import type { TraceAppearance } from './compare-chart-model'
import { summarizeTrace, type UnitGroup } from './compare-series'

/**
 * Accessible table of the series in one chart. It is the textual form of the chart and states per series the
 * resolution that was served and how many gaps the series has, so different sampling intervals stay visible.
 * @param props.group Traces that share a unit.
 * @param props.appearances Stroke style per trace id.
 */
export default function CompareTraceTable({
    group,
    appearances,
}: {
    group: UnitGroup
    appearances: ReadonlyMap<string, TraceAppearance>
}) {
    const unit = group.unit ?? ''
    return (
        <table className='compare-table'>
            <caption className='sr-only'>{group.title} series</caption>
            <thead>
                <tr>
                    <th scope='col'>Series</th>
                    <th scope='col'>Latest</th>
                    <th scope='col'>Peak</th>
                    <th scope='col'>Resolution</th>
                    <th scope='col'>Points</th>
                    <th scope='col'>Gaps</th>
                </tr>
            </thead>
            <tbody>
                {group.traces.map((trace) => {
                    const summary = summarizeTrace(trace)
                    const look = appearances.get(trace.id)
                    return (
                        <tr key={trace.id} data-trace-row={trace.id}>
                            <th scope='row'>
                                <span
                                    className='compare-swatch'
                                    style={{ background: look?.color }}
                                    aria-hidden='true'
                                />
                                <span className='compare-series-name'>
                                    {trace.targetName}
                                    <small>
                                        {trace.label}
                                        {trace.nodeName !== trace.targetName ? ` · ${trace.nodeName}` : ''}
                                    </small>
                                </span>
                            </th>
                            <td>{summary.latest === null ? 'no data' : fmt(summary.latest, unit)}</td>
                            <td>{summary.peak === null ? 'no data' : fmt(summary.peak, unit)}</td>
                            <td>{describeHistoryResolution(trace.resolutionSeconds, trace.tier)}</td>
                            <td>{summary.points}</td>
                            <td>{summary.gaps}</td>
                        </tr>
                    )
                })}
            </tbody>
        </table>
    )
}
