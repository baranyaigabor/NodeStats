import { formatLatency } from '../insights/insight-format'
import { buildLatencyPath, buildStateStrip, peakLatency, type SparklineBox } from './sparkline-geometry'
import { availabilityPercent, type HistoryPoint } from './uptime-model'

const BOX: SparklineBox = { width: 360, height: 56 }
const STRIP_HEIGHT = 6
const PERCENT_DIGITS = 1

/**
 * History of one check: the latency of every probe as a line, a strip below it that shows up, down and unknown
 * stretches, and the share of probes that succeeded. A failed probe leaves a gap in the line and never a zero.
 * @param props.points Probes, oldest first.
 * @param props.fromMs Start of the window.
 * @param props.toMs End of the window.
 * @param props.name Name of the check, for the label.
 */
export default function UptimeSparkline({
    points,
    fromMs,
    toMs,
    name,
}: {
    points: readonly HistoryPoint[]
    fromMs: number
    toMs: number
    name: string
}) {
    const path = buildLatencyPath(points, fromMs, toMs, BOX)
    const strip = buildStateStrip(points, fromMs, toMs, BOX)
    const availability = availabilityPercent(points)
    const peak = peakLatency(points)
    return (
        <figure className='uptime-history'>
            <svg
                viewBox={`0 0 ${BOX.width} ${BOX.height + STRIP_HEIGHT + 2}`}
                preserveAspectRatio='none'
                role='img'
                aria-label={`Latency and state of ${name} over the last day`}
            >
                {path && <path className='uptime-latency' d={path} />}
                <g transform={`translate(0 ${BOX.height + 2})`}>
                    {strip.map(({ x, width, state }) => (
                        <rect key={x} x={x} y={0} width={width} height={STRIP_HEIGHT} data-state={state} />
                    ))}
                </g>
            </svg>
            <figcaption>
                <span>{points.length} probes in the last day</span>
                <span>
                    {availability === undefined
                        ? 'No judged probe'
                        : `${availability.toFixed(PERCENT_DIGITS)} % succeeded`}
                </span>
                <span>peak {formatLatency(peak)}</span>
            </figcaption>
        </figure>
    )
}
