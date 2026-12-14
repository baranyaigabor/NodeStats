const maxLineLength = 2048
const staleAfterMs = 4000
const maxFrameMs = 5000
const maxFps = 100_000
const maxSamples = 8192
const scope = 'Foreground application, presented frame intervals'

const isNumberInRange = (value, minimum, maximum) =>
    typeof value === 'number' && Number.isFinite(value) && value > minimum && value <= maximum

/**
 * Validates one statistics line written by the overlay helper.
 *
 * @param {string} line One line of the helper output.
 * @returns {{ type: 'stats', generation: number, stats: object } | { type: 'reset', generation: number } | undefined}
 * The decoded message, or nothing when the line is not a well formed statistics message.
 */
function parseFrameStatsLine(line) {
    if (typeof line !== 'string' || line.length === 0 || line.length > maxLineLength) return
    let message
    try {
        message = JSON.parse(line)
    } catch {
        return
    }
    if (!message || message.type !== 'frameStats') return
    const { generation } = message
    if (!Number.isSafeInteger(generation) || generation < 0) return
    if (message.reset === true) return { type: 'reset', generation }
    const { samples, avgMs, p50Ms, p95Ms, p99Ms, avgFps, low1Fps, low01Fps } = message
    if (!Number.isSafeInteger(samples) || samples < 1 || samples > maxSamples) return
    if (![avgMs, p50Ms, p95Ms, p99Ms].every((value) => isNumberInRange(value, 0, maxFrameMs))) return
    if (!isNumberInRange(avgFps, 0, maxFps)) return
    if (low1Fps !== undefined && !isNumberInRange(low1Fps, 0, maxFps)) return
    if (low01Fps !== undefined && !isNumberInRange(low01Fps, 0, maxFps)) return
    return {
        type: 'stats',
        generation,
        stats: {
            samples,
            avgMs,
            p50Ms,
            p95Ms,
            p99Ms,
            avgFps,
            ...(low1Fps === undefined ? {} : { low1Fps }),
            ...(low01Fps === undefined ? {} : { low01Fps }),
        },
    }
}

const reading = (key, label, unit, value) => ({ key, label, unit, value, group: 'system', scope })

/**
 * Converts validated statistics into flat local sample metrics.
 *
 * The 1 percent and 0.1 percent lows are omitted until the helper has enough frames for them.
 *
 * @param {{ samples: number, avgMs: number, p50Ms: number, p95Ms: number, p99Ms: number, avgFps: number, low1Fps?: number, low01Fps?: number }} stats
 * Statistics of the frame window.
 * @returns {object[]} Metrics keyed `frame.time.*`, `frame.fps.*` and `frame.samples`.
 */
function frameStatsMetrics(stats) {
    return [
        reading('frame.time.avg', 'Frame time (average)', 'ms', stats.avgMs),
        reading('frame.time.p50', 'Frame time (median)', 'ms', stats.p50Ms),
        reading('frame.time.p95', 'Frame time (95th percentile)', 'ms', stats.p95Ms),
        reading('frame.time.p99', 'Frame time (99th percentile)', 'ms', stats.p99Ms),
        reading('frame.fps.avg', 'Frame rate (average)', 'FPS', stats.avgFps),
        ...(stats.low1Fps === undefined ? [] : [reading('frame.fps.low1', '1% low frame rate', 'FPS', stats.low1Fps)]),
        ...(stats.low01Fps === undefined
            ? []
            : [reading('frame.fps.low01', '0.1% low frame rate', 'FPS', stats.low01Fps)]),
        reading('frame.samples', 'Frames in statistics window', 'frames', stats.samples),
    ]
}

/**
 * Holds the newest frame statistics of the overlay helper and drops them once they go stale.
 *
 * @param {{ now?: () => number }} [options] Clock override for tests.
 * @returns {{ accept: (line: string) => void, clear: () => void, metrics: () => object[] }} The store.
 */
function createFrameStatsStore({ now = Date.now } = {}) {
    let current
    let generation = -1

    return {
        accept(line) {
            const message = parseFrameStatsLine(line)
            if (!message || message.generation < generation) return
            generation = message.generation
            current = message.type === 'stats' ? { stats: message.stats, receivedAt: now() } : undefined
        },
        clear() {
            current = undefined
            generation = -1
        },
        metrics() {
            return current && now() - current.receivedAt <= staleAfterMs ? frameStatsMetrics(current.stats) : []
        },
    }
}

/**
 * Splits a byte stream into lines without ever holding more than `maxLength` characters of a line.
 *
 * @param {(line: string) => void} onLine Called for every complete line that fits.
 * @param {number} [maxLength] Longest accepted line; longer lines are discarded whole.
 * @returns {(chunk: string) => void} The function that accepts decoded text chunks.
 */
function createLineReader(onLine, maxLength = maxLineLength) {
    let buffered = ''
    let discarding = false
    return (chunk) => {
        let rest = chunk
        for (;;) {
            const end = rest.indexOf('\n')
            if (end === -1) {
                if (discarding || buffered.length + rest.length > maxLength) {
                    buffered = ''
                    discarding = true
                } else {
                    buffered += rest
                }
                return
            }
            const line = buffered + rest.slice(0, end)
            const complete = !discarding && line.length <= maxLength
            buffered = ''
            discarding = false
            if (complete) onLine(line)
            rest = rest.slice(end + 1)
        }
    }
}

module.exports = { createFrameStatsStore, createLineReader, frameStatsMetrics, parseFrameStatsLine }
