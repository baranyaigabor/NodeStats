import {
    formatMemoryBytes,
    formatMemoryWindow,
    type MemoryGrowthFit,
    type MemoryGrowthSuspect,
    type MemoryTrendPoint,
} from '@fullstack-starter/shared'

const PERCENT = 100
const COORDINATE_DIGITS = 1
const FLAT_TREND_POSITION = 0.5

/** Width of the trend line in SVG units. */
export const TREND_WIDTH = 72

/** Height of the trend line in SVG units. */
export const TREND_HEIGHT = 18

/**
 * Describes the growth of a fit for people, for example `+120.0 MiB/h over 6 h`.
 * @param fit Measured regression of a suspect.
 */
export function growthLabel(fit: Pick<MemoryGrowthFit, 'growthBytesPerHour' | 'windowSeconds'>): string {
    const rate = formatMemoryBytes(fit.growthBytesPerHour)
    return `${rate.startsWith('-') ? '' : '+'}${rate}/h over ${formatMemoryWindow(fit.windowSeconds)}`
}

/**
 * Describes how trustworthy a fit is, for example `R² 0.99 · 361 samples · 100% coverage`.
 * @param fit Measured regression of a suspect.
 */
export function fitQuality(fit: Pick<MemoryGrowthFit, 'rSquared' | 'samples' | 'coverage'>): string {
    return [
        `R² ${fit.rSquared.toFixed(2)}`,
        `${fit.samples} samples`,
        `${Math.round(fit.coverage * PERCENT)}% coverage`,
    ].join(' · ')
}

/**
 * Builds the points attribute of an SVG polyline from a trend. A flat trend is drawn in the middle and a trend with
 * fewer than two points draws nothing.
 * @param trend Memory readings in time order.
 * @param width Width of the drawing area.
 * @param height Height of the drawing area.
 */
export function trendPoints(trend: readonly MemoryTrendPoint[], width = TREND_WIDTH, height = TREND_HEIGHT): string {
    if (trend.length < 2) return ''
    const times = trend.map(({ at }) => Date.parse(at))
    const values = trend.map(({ bytes }) => bytes)
    const [start, end] = [Math.min(...times), Math.max(...times)]
    const [low, high] = [Math.min(...values), Math.max(...values)]
    return trend
        .map((_, index) => {
            const x = end === start ? 0 : ((times[index] - start) / (end - start)) * width
            const level = high === low ? FLAT_TREND_POSITION : (values[index] - low) / (high - low)
            return `${x.toFixed(COORDINATE_DIGITS)},${((1 - level) * height).toFixed(COORDINATE_DIGITS)}`
        })
        .join(' ')
}

/**
 * Finds the suspect of one workload of one node.
 * @param suspects Suspects of the account, if loaded.
 * @param nodeId Node that reports the workload.
 * @param workloadId Workload identifier such as `workload.docker.<id>`.
 */
export function workloadSuspect(
    suspects: readonly MemoryGrowthSuspect[] | undefined,
    nodeId: string,
    workloadId: string,
): MemoryGrowthSuspect | undefined {
    return suspects?.find(
        ({ nodeId: suspectNode, subject }) =>
            suspectNode === nodeId && subject.kind === 'workload' && subject.id === workloadId,
    )
}
