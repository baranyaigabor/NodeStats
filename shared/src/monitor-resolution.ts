import { formatRefreshInterval, type MonitorTier } from './monitor.js'

const SECONDS_PER_MINUTE = 60
const SECONDS_PER_HOUR = 3600

const tierLabels: Record<MonitorTier, string> = {
    raw: 'raw samples',
    minute: 'minute rollup',
    hour: 'hourly rollup',
}

/**
 * Formats the width of one history bucket for people, such as `0.5s`, `10s`, `5 min` or `2 h`.
 *
 * Widths that are not a whole number of minutes or hours stay in seconds so the label never rounds.
 * @param seconds Bucket width in seconds.
 */
export function formatHistoryResolution(seconds: number): string {
    if (seconds < 1) return formatRefreshInterval(seconds * 1000)
    if (seconds >= SECONDS_PER_HOUR && seconds % SECONDS_PER_HOUR === 0) return `${seconds / SECONDS_PER_HOUR} h`
    if (seconds >= SECONDS_PER_MINUTE && seconds % SECONDS_PER_MINUTE === 0)
        return `${seconds / SECONDS_PER_MINUTE} min`
    return `${seconds}s`
}

/**
 * Builds the chart footer label that names the bucket width and, when the server reports it, the storage tier
 * that served the window.
 * @param resolutionSeconds Bucket width returned by the history API.
 * @param tier Tier returned by the history API. Older servers omit it.
 */
export function describeHistoryResolution(resolutionSeconds: number, tier?: MonitorTier): string {
    const resolution = `${formatHistoryResolution(resolutionSeconds)} resolution`
    return tier ? `${resolution} · ${tierLabels[tier]}` : resolution
}
