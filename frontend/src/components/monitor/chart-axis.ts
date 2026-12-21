/**
 * Value axes of the monitor charts. The ticks are picked here instead of by the chart library, so the label of a
 * tick has the precision its step needs (three ticks of a small value never all read "0"), and the width of the axis
 * follows the longest label instead of cutting it. Everything here is pure.
 * @module
 */

const BYTE_UNITS: readonly string[] = ['B', 'bytes', 'B/s', 'bytes/s']
const BYTE_SUFFIXES = ['B', 'KiB', 'MiB', 'GiB', 'TiB'] as const
const BYTE_BASE = 1024
const NICE_STEPS = [1, 2, 2.5, 5, 10] as const
const MAX_DECIMALS = 6
const DECIMAL_TOLERANCE = 1e-6
const DEFAULT_TICK_COUNT = 5

/** Pixels one character of an axis label takes (the monospace tick font of the charts). */
export const AXIS_CHAR_PX = 6.6
/** Pixels of an axis that are not label: the gap to the plot and a little air at the edge. */
export const AXIS_PADDING_PX = 14
export const AXIS_MIN_WIDTH_PX = 40
export const AXIS_MAX_WIDTH_PX = 120

/** Smallest and largest value a chart draws. */
export interface Extent {
    readonly min: number
    readonly max: number
}

/** What an axis shows. */
export interface AxisSpec {
    /** Unit of the label. A byte unit scales the label to KiB, MiB and so on. */
    readonly unit: string
    /** Multiplier from the plotted value to the shown one: 100 for a share of cores shown as a percentage. */
    readonly factor?: number
    /** Keep zero on the axis. Stacked areas and bars start at zero. */
    readonly includeZero?: boolean
    /** Fixed range of the axis, such as 0 to 100 for a percentage. It replaces the range of the data. */
    readonly range?: readonly [number, number]
    /** Keep the domain at the fixed range, such as a zoomed view, and drop the ticks outside it. */
    readonly exact?: boolean
    readonly tickCount?: number
}

/** A ready axis of a chart. */
export interface ChartAxis {
    readonly ticks: number[]
    readonly domain: [number, number]
    readonly width: number
    readonly format: (value: number) => string
}

function cleanNumber(value: number): number {
    return Number(value.toPrecision(12))
}

/**
 * Finds the smallest min and max of the finite values.
 * @param values Plotted values, `null` and missing ones are skipped.
 * @returns The extent, or `undefined` when no value is finite.
 */
export function extentOf(values: Iterable<number | null | undefined>): Extent | undefined {
    let min = Infinity
    let max = -Infinity
    for (const value of values) {
        if (typeof value !== 'number' || !Number.isFinite(value)) continue
        if (value < min) min = value
        if (value > max) max = value
    }
    return min <= max ? { min, max } : undefined
}

/**
 * Picks a round tick step (1, 2, 2.5 or 5 times a power of ten) that spreads the span over about `count` ticks.
 * @param span Distance from the smallest to the largest value.
 * @param count Wanted number of ticks.
 */
export function niceStep(span: number, count: number): number {
    const raw = span / Math.max(1, count - 1)
    if (!(raw > 0) || !Number.isFinite(raw)) return 1
    const magnitude = 10 ** Math.floor(Math.log10(raw))
    const normalized = raw / magnitude
    const multiplier = NICE_STEPS.find((candidate) => normalized <= candidate) ?? 10
    return multiplier * magnitude
}

/**
 * Ticks at round values that cover the range.
 * @param min Smallest value.
 * @param max Largest value.
 * @param count Wanted number of ticks.
 * @returns Ascending ticks, always at least two and with distinct values.
 */
export function niceTicks(min: number, max: number, count = DEFAULT_TICK_COUNT): number[] {
    let low = min
    let high = max
    if (low === high) {
        const pad = Math.abs(low) * 0.1 || 1
        low -= low === 0 ? 0 : pad
        high += pad
    }
    const step = niceStep(high - low, count)
    const first = Math.floor(low / step + 1e-9)
    const last = Math.ceil(high / step - 1e-9)
    const ticks: number[] = []
    for (let index = first; index <= last; index += 1) ticks.push(cleanNumber(index * step))
    return ticks.length >= 2 ? ticks : [cleanNumber(first * step), cleanNumber((first + 1) * step)]
}

/**
 * Counts the decimals a tick step needs so that neighbouring ticks read differently.
 * @param step Distance between two ticks in the shown unit.
 */
export function axisDecimals(step: number): number {
    const size = Math.abs(step)
    if (!(size > 0) || !Number.isFinite(size)) return 1
    for (let decimals = 0; decimals <= MAX_DECIMALS; decimals += 1) {
        const scaled = size * 10 ** decimals
        if (Math.abs(scaled - Math.round(scaled)) < DECIMAL_TOLERANCE * Math.max(1, scaled)) return decimals
    }
    return MAX_DECIMALS
}

function unitSuffix(unit: string): string {
    if (!unit) return ''
    return unit === '%' ? unit : ` ${unit}`
}

/**
 * Writes the label of one tick.
 * @param value Value of the tick in the shown unit.
 * @param unit Unit of the label.
 * @param step Distance between two ticks in the shown unit, which sets the precision.
 */
export function formatAxisValue(value: number, unit: string, step: number): string {
    if (!Number.isFinite(value)) return '—'
    if (BYTE_UNITS.includes(unit)) {
        const level = Math.min(
            BYTE_SUFFIXES.length - 1,
            Math.max(0, Math.floor(Math.log(Math.max(1, Math.abs(value))) / Math.log(BYTE_BASE))),
        )
        const decimals = axisDecimals(step / BYTE_BASE ** level)
        const text = new Intl.NumberFormat(undefined, { maximumFractionDigits: decimals }).format(
            value / BYTE_BASE ** level,
        )
        return `${text} ${BYTE_SUFFIXES[level]}${unit.endsWith('/s') ? '/s' : ''}`
    }
    const text = new Intl.NumberFormat(undefined, { maximumFractionDigits: axisDecimals(step) }).format(value)
    return text + unitSuffix(unit)
}

/**
 * Width an axis needs for its labels.
 * @param labels Labels of every tick.
 * @returns Pixels, between the minimum and the maximum width of an axis.
 */
export function axisWidth(labels: readonly string[]): number {
    const longest = labels.reduce((length, label) => Math.max(length, label.length), 0)
    const width = Math.ceil(longest * AXIS_CHAR_PX) + AXIS_PADDING_PX
    return Math.min(AXIS_MAX_WIDTH_PX, Math.max(AXIS_MIN_WIDTH_PX, width))
}

function byteScale(extent: Extent): number {
    const largest = Math.max(Math.abs(extent.min), Math.abs(extent.max), 1)
    const level = Math.min(BYTE_SUFFIXES.length - 1, Math.floor(Math.log(largest) / Math.log(BYTE_BASE)))
    return BYTE_BASE ** Math.max(0, level)
}

/**
 * Builds the axis of a chart: round ticks, the domain they span, a label for every tick and the width that fits the
 * labels.
 * @param extent Extent of the plotted values, `undefined` when nothing is plotted.
 * @param spec What the axis shows.
 */
export function buildAxis(extent: Extent | undefined, spec: AxisSpec): ChartAxis {
    const factor = spec.factor ?? 1
    const count = spec.tickCount ?? DEFAULT_TICK_COUNT
    let low = spec.range ? spec.range[0] : (extent?.min ?? 0)
    let high = spec.range ? spec.range[1] : (extent?.max ?? 1)
    if (spec.includeZero && !spec.range) {
        low = Math.min(low, 0)
        high = Math.max(high, 0)
    }
    const shownLow = low * factor
    const shownHigh = high * factor
    const scale = BYTE_UNITS.includes(spec.unit) ? byteScale({ min: shownLow, max: shownHigh }) : 1
    const shownTicks = niceTicks(shownLow / scale, shownHigh / scale, count).map((tick) => cleanNumber(tick * scale))
    const step = shownTicks[1]! - shownTicks[0]!
    const roundTicks = shownTicks.map((tick) => cleanNumber(tick / factor))
    const inside = spec.exact && spec.range ? roundTicks.filter((tick) => tick >= low && tick <= high) : roundTicks
    const ticks = inside.length >= 2 ? inside : spec.exact ? [low, high] : roundTicks
    const format = (value: number) => formatAxisValue(value * factor, spec.unit, step)
    return {
        ticks,
        domain: spec.exact && spec.range ? [low, high] : [ticks[0]!, ticks[ticks.length - 1]!],
        width: axisWidth(ticks.map(format)),
        format,
    }
}
