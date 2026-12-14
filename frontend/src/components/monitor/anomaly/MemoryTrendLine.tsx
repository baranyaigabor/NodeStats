import type { MemoryTrendPoint } from '@fullstack-starter/shared'
import { TREND_HEIGHT, TREND_WIDTH, trendPoints } from './memory-growth-format'

/**
 * Small line chart of the memory readings of a suspect. It draws nothing until the trend has two points.
 * @param props.trend Memory readings in time order.
 */
export function MemoryTrendLine({ trend }: { trend: readonly MemoryTrendPoint[] }) {
    const points = trendPoints(trend)
    if (!points) return null
    return (
        <svg
            role='img'
            aria-label='Memory trend over the fitted window'
            className='h-[18px] w-[72px] shrink-0 overflow-visible'
            viewBox={`0 0 ${TREND_WIDTH} ${TREND_HEIGHT}`}
            preserveAspectRatio='none'
        >
            <polyline
                points={points}
                fill='none'
                stroke='currentColor'
                strokeWidth={1.5}
                strokeLinecap='round'
                strokeLinejoin='round'
                vectorEffect='non-scaling-stroke'
            />
        </svg>
    )
}
