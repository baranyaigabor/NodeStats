import { formatDateTime } from '../insights/insight-format'
import { kindView, type Timeline, type TimelineBin } from './audit-model'

const VIEW_WIDTH = 720
const VIEW_HEIGHT = 120
const PLOT_TOP = 6
const PLOT_BOTTOM = VIEW_HEIGHT - 4
const BAR_GAP_RATIO = 0.18
const MIN_VISIBLE_HEIGHT = 2

function binTitle(bin: TimelineBin, timeline: Timeline): string {
    const when = formatDateTime(new Date(bin.startMs).toISOString())
    if (!bin.covered) return `${when}: no data collected yet`
    const parts = timeline.kinds
        .filter((kind) => bin.byKind[kind])
        .map((kind) => `${kindView(kind).label} ${bin.byKind[kind]}`)
    return parts.length > 0 ? `${when}: ${parts.join(', ')}` : `${when}: no events`
}

function BinBars({
    bin,
    index,
    barWidth,
    scale,
    timeline,
}: {
    bin: TimelineBin
    index: number
    barWidth: number
    scale: number
    timeline: Timeline
}) {
    const x = index * barWidth
    const width = barWidth * (1 - BAR_GAP_RATIO)
    let top = PLOT_BOTTOM
    const stacks = timeline.kinds.flatMap((kind) => {
        const count = bin.byKind[kind] ?? 0
        if (count === 0) return []
        const height = Math.max(MIN_VISIBLE_HEIGHT, count * scale)
        top -= height
        return [{ kind, y: top, height }]
    })
    return (
        <g data-covered={bin.covered}>
            <title>{binTitle(bin, timeline)}</title>
            {!bin.covered && (
                <rect className='audit-bin-unknown' x={x} y={PLOT_TOP} width={width} height={PLOT_BOTTOM - PLOT_TOP} />
            )}
            {stacks.map(({ kind, y, height }) => (
                <rect key={kind} x={x} y={y} width={width} height={height} fill={kindView(kind).color} />
            ))}
        </g>
    )
}

/**
 * Stacked bars of the authentication events over time, one bar per hour or day and one color per kind. A bar
 * before the source reported anything is drawn as unknown and never as zero. The values are also in the table
 * below the chart, so the colors never carry the meaning alone.
 * @param props.timeline Bins of the window.
 */
export default function AuditTimeline({ timeline }: { timeline: Timeline }) {
    const barWidth = VIEW_WIDTH / timeline.bins.length
    const scale = timeline.maxTotal > 0 ? (PLOT_BOTTOM - PLOT_TOP) / timeline.maxTotal : 0
    return (
        <figure className='audit-timeline'>
            <svg
                viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
                preserveAspectRatio='none'
                role='img'
                aria-label={`Authentication events per ${timeline.unit}, peak ${timeline.maxTotal}`}
            >
                {timeline.bins.map((bin, index) => (
                    <BinBars
                        key={bin.startMs}
                        bin={bin}
                        index={index}
                        barWidth={barWidth}
                        scale={scale}
                        timeline={timeline}
                    />
                ))}
            </svg>
            <figcaption>
                <span>{formatDateTime(new Date(timeline.bins[0].startMs).toISOString())}</span>
                <span className='insight-count'>peak {timeline.maxTotal} per bar</span>
                <span>now</span>
            </figcaption>
        </figure>
    )
}
