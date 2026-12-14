'use client'

import { useId, useState, type PointerEvent } from 'react'
import { clock, fmt } from '../data'
import {
    laneRuns,
    linearScale,
    pointNear,
    timeTicks,
    tracePath,
    valueAxis,
    type TraceAppearance,
} from './compare-chart-model'
import type { UnitGroup, WindowBounds } from './compare-series'
import { useElementWidth } from './useElementWidth'

const PLOT_HEIGHT = 230
const MARGIN = { top: 12, right: 18, bottom: 28, left: 64 }
const LANE_HEIGHT = 6
const LANE_GAP = 4
const LANE_TOP_GAP = 6
const TIME_TICKS = 6
const MS_PER_DAY = 86_400_000
const HATCH_SIZE = 6

function formatTick(value: number, duration: number): string {
    return new Date(value).toLocaleString(
        undefined,
        duration >= 5 * MS_PER_DAY
            ? { month: 'short', day: 'numeric' }
            : {
                  ...(duration >= MS_PER_DAY ? ({ month: 'short', day: 'numeric' } as const) : {}),
                  hour: '2-digit',
                  minute: '2-digit',
                  hour12: false,
              },
    )
}

/**
 * Chart of one unit group. All traces share the absolute time axis of the comparison window; a line breaks
 * wherever a trace has a gap, and one coverage lane per trace shows its holes and sampling.
 * @param props.group Traces that share a unit.
 * @param props.window Fixed window of the comparison.
 * @param props.appearances Stroke style per trace id.
 */
export default function CompareChart({
    group,
    window,
    appearances,
}: {
    group: UnitGroup
    window: WindowBounds
    appearances: ReadonlyMap<string, TraceAppearance>
}) {
    const hatchId = useId()
    const [ref, width] = useElementWidth<HTMLDivElement>()
    const [hover, setHover] = useState<number | null>(null)
    const unit = group.unit ?? ''
    const duration = window.end - window.start
    const lanesHeight = group.traces.length * (LANE_HEIGHT + LANE_GAP)
    const height = MARGIN.top + PLOT_HEIGHT + MARGIN.bottom + LANE_TOP_GAP + lanesHeight
    const plotLeft = MARGIN.left
    const plotRight = Math.max(plotLeft + 1, width - MARGIN.right)
    const axis = valueAxis(group.unit, group.traces)
    const x = linearScale([window.start, window.end], [plotLeft, plotRight])
    const y = linearScale([axis.min, axis.max], [MARGIN.top + PLOT_HEIGHT, MARGIN.top])
    const lanesTop = MARGIN.top + PLOT_HEIGHT + MARGIN.bottom + LANE_TOP_GAP

    function track(event: PointerEvent<SVGSVGElement>) {
        const offset = event.clientX - event.currentTarget.getBoundingClientRect().left
        if (offset < plotLeft || offset > plotRight) {
            setHover(null)
            return
        }
        setHover(window.start + ((offset - plotLeft) / (plotRight - plotLeft)) * duration)
    }

    return (
        <div ref={ref} className='compare-chart'>
            <svg
                width={width}
                height={height}
                role='img'
                aria-label={`${group.title} chart of ${group.traces.length} series. The table below lists every value.`}
                onPointerMove={track}
                onPointerLeave={() => setHover(null)}
            >
                <defs>
                    <pattern
                        id={hatchId}
                        width={HATCH_SIZE}
                        height={HATCH_SIZE}
                        patternUnits='userSpaceOnUse'
                        patternTransform='rotate(45)'
                    >
                        <line x1='0' y1='0' x2='0' y2={HATCH_SIZE} stroke='#6c6d72' strokeWidth='2' />
                    </pattern>
                </defs>
                {axis.ticks.map((tick) => (
                    <g key={tick}>
                        <line
                            x1={plotLeft}
                            x2={plotRight}
                            y1={y(tick)}
                            y2={y(tick)}
                            stroke='#35363c'
                            strokeDasharray='3 5'
                        />
                        <text
                            x={plotLeft - 8}
                            y={y(tick)}
                            textAnchor='end'
                            dominantBaseline='middle'
                            className='compare-axis'
                        >
                            {fmt(tick, unit)}
                        </text>
                    </g>
                ))}
                {timeTicks(window, TIME_TICKS).map((tick) => (
                    <text
                        key={tick}
                        x={x(tick)}
                        y={MARGIN.top + PLOT_HEIGHT + 18}
                        textAnchor='middle'
                        className='compare-axis'
                    >
                        {formatTick(tick, duration)}
                    </text>
                ))}
                {group.traces.map((trace) => {
                    const look = appearances.get(trace.id)
                    return (
                        <path
                            key={trace.id}
                            d={tracePath(trace, x, y)}
                            fill='none'
                            stroke={look?.color}
                            strokeWidth={2}
                            strokeDasharray={look?.dash || undefined}
                            strokeLinecap='round'
                            strokeLinejoin='round'
                            data-trace={trace.id}
                        />
                    )
                })}
                {group.traces.map((trace, index) => {
                    const look = appearances.get(trace.id)
                    const top = lanesTop + index * (LANE_HEIGHT + LANE_GAP)
                    return (
                        <g key={trace.id} aria-hidden='true' data-lane={trace.id}>
                            {laneRuns(trace, window).map(({ from, to, kind }) => (
                                <rect
                                    key={`${kind}:${from}`}
                                    x={x(from)}
                                    y={top}
                                    width={Math.max(1, x(to) - x(from))}
                                    height={LANE_HEIGHT}
                                    rx={2}
                                    fill={kind === 'data' ? look?.color : `url(#${hatchId})`}
                                    fillOpacity={kind === 'data' ? 0.85 : 1}
                                    data-run={kind}
                                />
                            ))}
                        </g>
                    )
                })}
                {hover !== null && (
                    <line
                        x1={x(hover)}
                        x2={x(hover)}
                        y1={MARGIN.top}
                        y2={MARGIN.top + PLOT_HEIGHT}
                        stroke='#94949e'
                        strokeDasharray='3 4'
                    />
                )}
            </svg>
            {hover !== null && (
                <div
                    className='chart-tip compare-tip'
                    style={{ left: Math.min(width - 250, Math.max(0, x(hover) + 12)), top: MARGIN.top }}
                >
                    <small>{clock(hover, duration >= MS_PER_DAY)}</small>
                    {group.traces.map((trace) => {
                        const point = pointNear(trace, hover)
                        return (
                            <div key={trace.id}>
                                <span>
                                    <i style={{ background: appearances.get(trace.id)?.color }} />
                                    {trace.targetName}
                                </span>
                                <b>{point ? fmt(point.value, unit) : 'no data'}</b>
                            </div>
                        )
                    })}
                </div>
            )}
        </div>
    )
}
