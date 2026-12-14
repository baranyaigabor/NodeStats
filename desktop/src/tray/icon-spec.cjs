const barMetrics = ['cpu', 'gpu', 'memory']
const levelThresholds = {
    cpu: { tempered: 60, overloaded: 85 },
    gpu: { tempered: 60, overloaded: 85 },
    memory: { tempered: 70, overloaded: 85 },
}
const quantizationStep = 5
const staleAfterMs = 120_000

/**
 * @typedef {'good' | 'tempered' | 'overloaded' | 'unknown'} BarLevel
 * @typedef {'live' | 'stale' | 'offline' | 'error' | 'loading' | 'idle'} IconTone
 * @typedef {{ metric: string, value: number | null, level: BarLevel }} IconBar
 * @typedef {{ tone: IconTone, bars: IconBar[] }} IconSpec
 */

/**
 * Rounds a percentage to the step the rasterizer distinguishes, so tiny jitter does not trigger a redraw.
 *
 * @param {number | null} value Percentage between zero and one hundred, or `null` when unknown.
 * @returns {number | null} The quantized percentage.
 */
function quantizePercent(value) {
    if (value === null) return null
    return Math.min(100, Math.max(0, Math.round(value / quantizationStep) * quantizationStep))
}

/**
 * Classifies a utilization reading with the same thresholds the Performance Monitor HUD uses.
 *
 * @param {string} metric One of `cpu`, `gpu` or `memory`.
 * @param {number | null} value Percentage between zero and one hundred, or `null` when unknown.
 * @returns {BarLevel} The severity bucket.
 */
function levelFor(metric, value) {
    if (value === null) return 'unknown'
    const { tempered, overloaded } = levelThresholds[metric]
    if (value >= overloaded) return 'overloaded'
    if (value >= tempered) return 'tempered'
    return 'good'
}

/**
 * Builds the three CPU, GPU and RAM bars of a node.
 *
 * @param {{ values?: Record<string, number | null> } | undefined} node Featured node of the tray snapshot.
 * @returns {IconBar[]} One bar per utilization metric. The value is quantized for drawing, the level uses the raw
 * reading, and unknown readings stay `null`.
 */
function barsFor(node) {
    return barMetrics.map((metric) => {
        const reading = node?.values?.[metric] ?? null
        return { metric, value: quantizePercent(reading), level: levelFor(metric, reading) }
    })
}

/**
 * Derives what the dynamic tray icon should show from the sanitized tray snapshot.
 *
 * Stale means the workspace stopped publishing for longer than {@link staleAfterMs}. Offline and never-seen nodes
 * keep empty bars so a zero reading is never confused with missing data.
 *
 * @param {{ phase: string, nodes: Array<{ status: string, values?: Record<string, number | null> }> }} state
 * Sanitized snapshot from `normalizeSnapshot`.
 * @param {{ now?: number, receivedAt?: number }} [timing] Current time and the time the snapshot was received.
 * @returns {IconSpec} The icon description.
 */
function deriveIconSpec(state, { now = Date.now(), receivedAt = now } = {}) {
    const featured = state.nodes[0]
    const empty = barsFor(undefined)
    if (!featured) {
        if (state.phase === 'error') return { tone: 'error', bars: empty }
        return { tone: state.phase === 'loading' ? 'loading' : 'idle', bars: empty }
    }
    if (featured.status === 'Offline') return { tone: 'offline', bars: empty }
    if (featured.status === 'Paired') return { tone: 'idle', bars: empty }
    const bars = barsFor(featured)
    if (state.phase === 'error' || now - receivedAt > staleAfterMs) return { tone: 'stale', bars }
    return { tone: 'live', bars }
}

/**
 * Serializes an icon description into a stable cache key.
 *
 * @param {IconSpec} spec Icon description.
 * @returns {string} A string that is equal for equal pictures.
 */
function iconSpecKey(spec) {
    return `${spec.tone}:${spec.bars.map(({ value, level }) => `${value ?? 'x'}${level[0]}`).join(',')}`
}

module.exports = { barMetrics, deriveIconSpec, iconSpecKey, levelFor, quantizePercent, staleAfterMs }
